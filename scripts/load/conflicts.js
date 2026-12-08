import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { mkdir, writeFile } from 'node:fs/promises';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../dist/generated/prisma/client.js';
import { createPrismaReservationRepo } from '../../dist/infrastructure/database/reservation.prisma-repository.js';
import { currentProcessId, withLog } from '../../dist/log.js';
import { testEnv } from './database.js';

const { DATABASE_URL: connectionString } = await testEnv();
const indexed = process.argv.includes('--index-plan');
const config = indexed
  ? { connectionString, options: '-c enable_seqscan=off' }
  : { connectionString };
const observer = new pg.Client(config);
const pool = new pg.Pool({ ...config, max: 2 });
const db = new PrismaClient({ adapter: new PrismaPg(pool) });
const repo = createPrismaReservationRepo(db);
const tag = randomUUID();
const report = {
  mode: indexed ? 'index-plan' : 'default',
  pairs: [],
  failures: [],
  snapshots: [],
};
const samples = new Map();
const reads = new Map();
let gate;

pool.on('connect', (client) => {
  const query = client.query.bind(client);
  client.query = async (statement, ...args) => {
    const sql = statement.text ?? statement;
    const sample = samples.get(currentProcessId());
    if (sample && gate && sql.startsWith('SELECT'))
      reads.set(sql, statement.values);
    if (sample && gate && /^UPDATE .*?"Stock" SET/i.test(sql))
      await gate(client.processID);
    try {
      return await query(statement, ...args);
    } catch (error) {
      if (sample)
        report.failures.push({
          processId: sample.id,
          attempt: sample.attempts.length + 1,
          sql,
          code: error.code,
          detail: error.detail,
        });
      throw error;
    }
  };
});

function captureReads(operation) {
  const pids = new Set();
  const ready = Promise.withResolvers();
  let timer;
  gate = async (pid) => {
    pids.add(pid);
    if (!timer) {
      timer = setTimeout(
        () =>
          ready.reject(
            new Error('Second transaction did not reach Stock update'),
          ),
        3000,
      );
    }
    if (pids.size === 2) {
      clearTimeout(timer);
      gate = undefined;
      try {
        const locks = await observer.query(
          `SELECT pid, relation::regclass::text AS relation, locktype, page, tuple
          FROM pg_locks WHERE pid = ANY($1) AND mode = 'SIReadLock'
          ORDER BY relation, locktype, pid`,
          [[...pids]],
        );
        report.snapshots.push({ operation, locks: locks.rows });
        ready.resolve();
      } catch (error) {
        ready.reject(error);
      }
    }
    await ready.promise;
  };
  return () => {
    clearTimeout(timer);
    gate = undefined;
  };
}

const topic = channel('komora.tx.attempt');
const record = (event) => samples.get(event.processId)?.attempts.push(event);
topic.subscribe(record);

async function pair(operation, users, run, action) {
  const release = run === 0 ? captureReads(operation) : undefined;
  try {
    const results = await Promise.allSettled(
      users.map(async (user, i) => {
        const id = `${operation}-${run}-${i}`;
        const sample = {
          id,
          operation,
          run,
          userId: user.userId,
          productId: user.productId,
          attempts: [],
        };
        report.pairs.push(sample);
        samples.set(id, sample);
        return withLog(() => action(user, i), id);
      }),
    );
    return results.map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
  } finally {
    release?.();
  }
}

await observer.connect();
try {
  const settings = await pool.query('SHOW enable_seqscan');
  report.enableSeqscan = settings.rows[0].enable_seqscan;
  assert.equal(report.enableSeqscan, indexed ? 'off' : 'on');
  assert.equal(
    (await observer.query('SHOW enable_seqscan')).rows[0].enable_seqscan,
    report.enableSeqscan,
  );
  const users = (
    await observer.query(`SELECT u.id AS "userId", p.id AS "productId" FROM
    (VALUES ('user1@load.example','LOAD-1'),('user2@load.example','LOAD-2')) AS fixture(email,code)
    JOIN "User" u USING(email) JOIN "Product" p ON p."articleCode"=fixture.code ORDER BY u.id`)
  ).rows;
  assert.equal(users.length, 2);
  const stocks = async () =>
    (
      await observer.query(
        'SELECT * FROM "Stock" WHERE "productId" = ANY($1) ORDER BY "productId"',
        [users.map((u) => u.productId)],
      )
    ).rows;
  const before = await stocks();
  try {
    async function runPair(run) {
      const create = (user, suffix) =>
        repo.create({
          ...user,
          quantity: 1,
          idempotencyKey: `${tag}-${run}-${suffix}-${user.userId}`,
        });
      const created = await pair('create', users, run, (user) =>
        create(user, 'create'),
      );
      for (const item of created) {
        assert.equal(item.kind, 'created');
        const { id: reservationId, userId } = item.reservation;
        assert.equal(
          (await repo.cancel({ reservationId, userId })).kind,
          'cancelled',
        );
      }
      const inputs = [];
      for (const user of users) {
        const item = await create(user, 'cancel');
        assert.equal(item.kind, 'created');
        inputs.push({
          reservationId: item.reservation.id,
          userId: user.userId,
        });
      }
      const cancelled = await pair('cancel', users, run, (_, i) =>
        repo.cancel(inputs[i]),
      );
      assert.ok(cancelled.every((item) => item.kind === 'cancelled'));
    }
    for (let run = 1; run <= 10; run++) await runPair(run);
    await runPair(0);
    report.plans = [];
    for (const [sql, params] of reads) {
      const plan = await observer.query(
        'EXPLAIN (ANALYZE, BUFFERS) ' + sql,
        params,
      );
      report.plans.push({
        sql,
        params,
        plan: plan.rows.map((r) => r['QUERY PLAN']),
      });
    }
  } finally {
    const rows = (
      await observer.query(
        `SELECT r.id, r."userId", r.status FROM "Reservation" r JOIN "ReservationIdempotencyKey" k ON k."reservationId"=r.id WHERE k.key LIKE $1`,
        [tag + '-%'],
      )
    ).rows;
    for (const row of rows.filter((r) => r.status === 'ACTIVE'))
      await repo.cancel({ reservationId: row.id, userId: row.userId });
    assert.deepEqual(await stocks(), before);
    await observer.query('BEGIN');
    await observer.query(
      'DELETE FROM "ReservationIdempotencyKey" WHERE key LIKE $1',
      [tag + '-%'],
    );
    await observer.query(
      `DELETE FROM "Reservation" WHERE id=ANY($1) AND status='CANCELLED'`,
      [rows.map((r) => r.id)],
    );
    await observer.query('COMMIT');
    await mkdir('reports/profile', { recursive: true });
    await writeFile(
      indexed
        ? 'reports/profile/conflict-pairs-index.json'
        : 'reports/profile/conflict-pairs.json',
      JSON.stringify(report, null, 2),
    );
    for (const op of ['create', 'cancel']) {
      const natural = report.pairs.filter((p) => p.operation === op && p.run);
      console.log(
        op,
        'ordinary calls:',
        natural.length,
        'retried:',
        natural.filter((p) => p.attempts.length > 1).length,
      );
    }
  }
} finally {
  topic.unsubscribe(record);
  await db.$disconnect();
  await pool.end();
  await observer.end();
}
