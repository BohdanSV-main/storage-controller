import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createPrismaClient } from '../../dist/infrastructure/database/prisma-client.js';
import { login, origin, latency, request } from './client.js';
import { testEnv } from './database.js';

const db = createPrismaClient((await testEnv()).DATABASE_URL);
const list = '/api/reservations';
const rounds = [5, 200, 200, 200];
const results = [];

async function measure(operation, run, count, send, check) {
  const times = [];
  let errors = 0;
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    try {
      const sent = performance.now();
      const res = await send(i);
      const body = await res.json();
      const ms = performance.now() - sent;
      assert.equal(res.status, 200);
      check(body, i);
      times.push(ms);
    } catch (error) {
      if (++errors === 1) console.error(operation, error.message);
    }
  }
  const seconds = (performance.now() - start) / 1000;
  const row = {
    operation,
    run: run || 'warm-up',
    requests: count,
    errors,
    'ok/s': +(times.length / seconds).toFixed(1),
    ...latency(times),
  };
  console.table([row]);
  results.push(row);
  if (errors) process.exitCode = 1;
  return times.length;
}

async function issueBatch(worker, userId, baseline, run, count) {
  const product = await db.product.create({
    data: {
      articleCode: 'warehouse-' + randomUUID(),
      name: 'Load test',
      desc: '',
      stock: { create: { onHand: count, reserved: count } },
      reservations: {
        createMany: {
          data: Array.from({ length: count }, () => ({ userId, quantity: 1 })),
        },
      },
    },
    select: {
      id: true,
      reservations: { select: { id: true }, orderBy: { id: 'asc' } },
    },
  });
  const where = { productId: product.id };
  try {
    const issued = await measure(
      'issue',
      run,
      count,
      (i) =>
        request(`${list}/${product.reservations[i].id}/issue`, {
          method: 'POST',
          headers: { ...worker.headers, origin },
        }),
      (row, i) => {
        assert.equal(row.id, product.reservations[i].id);
        assert.equal(row.status, 'ISSUED');
        assert.equal(row.issuedById, worker.id);
        assert.ok(Number.isFinite(Date.parse(row.closedAt)));
      },
    );
    const left = count - issued;
    const stock = await db.stock.findUniqueOrThrow({ where });
    assert.equal(stock.onHand, left);
    assert.equal(stock.reserved, left);
    const active = await activeIds(worker);
    const unissued = await db.reservation.findMany({
      where: { ...where, status: 'ACTIVE' },
      select: { id: true },
    });
    assert.equal(unissued.length, left);
    assert.deepEqual(
      active,
      new Set([...baseline, ...unissued.map((r) => r.id)]),
    );
  } finally {
    await db.$transaction([
      db.reservation.deleteMany({ where }),
      db.stock.delete({ where }),
      db.product.delete({ where: { id: product.id } }),
    ]);
  }
}

async function activeIds(worker) {
  const res = await request(list, { headers: worker.headers });
  assert.equal(res.status, 200);
  return reservationIds(await res.json());
}

function reservationIds(rows) {
  assert.ok(rows.every((row) => row.status === 'ACTIVE'));
  const ids = new Set(rows.map((row) => row.id));
  assert.equal(ids.size, rows.length);
  return ids;
}

try {
  const version = await request('/version');
  assert.equal(version.status, 200);
  const { sha } = await version.json();
  console.log('Build SHA:', sha);
  const worker = await login('worker@load.example');
  try {
    assert.equal(worker.role, 'WORKER');
    const baseline = await activeIds(worker);
    assert.equal(baseline.size, 400, 'Expected 400 active load reservations');
    for (const [run, count] of rounds.entries()) {
      await measure(
        'active list',
        run,
        count,
        () => request(list, { headers: worker.headers }),
        (rows) => assert.deepEqual(reservationIds(rows), baseline),
      );
    }
    const user = await db.user.findUniqueOrThrow({
      where: { email: 'user1@load.example' },
      select: { id: true },
    });
    for (const [run, count] of rounds.entries())
      await issueBatch(worker, user.id, baseline, run, count);
    assert.deepEqual(await activeIds(worker), baseline);
    await mkdir('reports/profile', { recursive: true });
    await writeFile(
      'reports/profile/warehouse.json',
      JSON.stringify({ sha, active: baseline.size, results }, null, 2) + '\n',
    );
  } finally {
    const res = await request('/api/auth/logout', {
      method: 'POST',
      headers: { ...worker.headers, origin },
    });
    assert.equal(res.status, 204);
  }
} finally {
  await db.$disconnect();
}
