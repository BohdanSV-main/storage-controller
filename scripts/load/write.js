import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { login, origin, printRound, request, signalProfile } from './client.js';
import { testEnv } from './database.js';

const { DATABASE_URL } = await testEnv();
const db = new pg.Client({ connectionString: DATABASE_URL });
const sessions = [];
const routes = ['create', 'cancel'];
const shared = process.argv.includes('--shared');

async function stock() {
  const result = await db.query(
    `
    SELECT s."productId", s."onHand", s.reserved
    FROM "Stock" s JOIN "Product" p ON p.id = s."productId"
    WHERE p."articleCode" = ANY($1) ORDER BY s."productId"
  `,
    [Array.from({ length: 10 }, (_, i) => 'LOAD-' + (i + 1))],
  );
  return result.rows;
}

async function round(clients, count, run = 0) {
  const label = run ? 'run ' + run : 'warm-up';
  const profile = run > 0 && process.argv.includes('--profile');
  const before = await stock();
  assert.equal(before.length, 10, 'Expected ten load products');
  const products = shared ? before.slice(0, 1) : before;
  assert.ok(products.every((p) => p.onHand - p.reserved >= 10));
  console.log(
    shared ? 'Shared product:' : 'Distributed products:',
    products.map((p) => p.productId).join(', '),
  );
  const tag = randomUUID();
  const stats = routes.map(() => ({ times: [], errors: 0 }));
  try {
    if (profile) await signalProfile('start', run, clients);
    const start = performance.now();
    let seconds;
    try {
      await runClients(clients, count, products, tag, label, stats);
      seconds = (performance.now() - start) / 1000;
    } finally {
      if (profile) await signalProfile('stop', run, clients);
    }

    console.log(
      `${clients} clients, ${label}, ${seconds.toFixed(2)} s, latency in ms`,
    );
    printRound(routes, stats, seconds);
    if (stats.some((s) => s.errors)) process.exitCode = 1;
  } finally {
    await cleanupRound(tag, before, stats[0].times.length);
  }
}

async function runClients(clients, count, products, tag, label, stats) {
  await Promise.all(
    sessions.slice(0, clients).map(async (session, worker) => {
      const headers = {
        ...session.headers,
        origin,
        'x-load-round': `${clients}/${label}`,
      };
      for (let i = worker; i < count; i += clients) {
        const productId = products[i % products.length].productId;
        let step = 0;
        try {
          let started = performance.now();
          const created = await request('/api/reservations', {
            method: 'POST',
            headers: {
              ...headers,
              'content-type': 'application/json',
              'idempotency-key': tag + '-' + i,
            },
            body: JSON.stringify({ productId, quantity: 1 }),
          });
          const active = await created.json();
          const createMs = performance.now() - started;
          assert.equal(created.status, 201);
          assert.ok(Number.isInteger(active.id));
          assert.equal(active.status, 'ACTIVE');
          assert.equal(active.productId, productId);
          assert.equal(active.userId, session.id);
          assert.equal(active.quantity, 1);
          stats[0].times.push(createMs);
          step = 1;
          started = performance.now();
          const cancelled = await request(
            `/api/reservations/${active.id}/cancel`,
            { method: 'POST', headers },
          );
          const closed = await cancelled.json();
          const cancelMs = performance.now() - started;
          assert.equal(cancelled.status, 200);
          assert.equal(closed.id, active.id);
          assert.equal(closed.status, 'CANCELLED');
          stats[1].times.push(cancelMs);
        } catch (error) {
          if (++stats[step].errors === 1)
            console.error(routes[step], error.message);
        }
      }
    }),
  );
}

async function cleanupRound(tag, before, created) {
  const pending = await db.query(
    `SELECT r.id, r."userId" FROM "Reservation" r
     JOIN "ReservationIdempotencyKey" k ON k."reservationId" = r.id
     WHERE k.key LIKE $1 AND r.status = 'ACTIVE'`,
    [tag + '-%'],
  );
  const restored = JSON.stringify(await stock()) === JSON.stringify(before);
  console.log(
    `Active after run: ${pending.rowCount}, stock restored: ${restored}`,
  );
  if (!restored || pending.rowCount) process.exitCode = 1;
  for (const row of pending.rows) {
    const session = sessions.find((s) => s.id === row.userId);
    const res = await request(`/api/reservations/${row.id}/cancel`, {
      method: 'POST',
      headers: { ...session.headers, origin },
    });
    assert.equal(res.status, 200, 'Cleanup failed: ' + tag);
  }
  assert.deepEqual(
    await stock(),
    before,
    'Stock mismatch after cleanup: ' + tag,
  );
  await db.query('BEGIN');
  try {
    const keys = await db.query(
      'DELETE FROM "ReservationIdempotencyKey" WHERE key LIKE $1 RETURNING "reservationId"',
      [tag + '-%'],
    );
    const stored = keys.rows.map((row) => row.reservationId);
    if (stored.length !== created) process.exitCode = 1;
    const closed = await db.query(
      `DELETE FROM "Reservation" WHERE id = ANY($1::int[]) AND status = 'CANCELLED' AND "closedAt" IS NOT NULL`,
      [stored],
    );
    assert.equal(
      closed.rowCount,
      stored.length,
      'Expected all reservations to be closed',
    );
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

await db.connect();
try {
  const version = await request('/version');
  assert.equal(version.status, 200);
  console.log('Build SHA:', (await version.json()).sha);
  for (const clients of [1, 10]) {
    const start = performance.now();
    while (sessions.length < clients)
      sessions.push(await login(`user${sessions.length + 1}@load.example`));
    console.log(
      `Additional logins: ${Math.round(performance.now() - start)} ms`,
    );
    await round(clients, clients * 5);
    for (let run = 1; run <= 3; run++) await round(clients, 200, run);
  }
} finally {
  try {
    for (const { headers } of sessions) {
      const res = await request('/api/auth/logout', {
        method: 'POST',
        headers: { ...headers, origin },
      });
      assert.equal(res.status, 204);
    }
  } finally {
    await db.end();
  }
}
