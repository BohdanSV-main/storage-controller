import assert from 'node:assert/strict';

import {
  login,
  request,
  origin,
  latency,
  printRound,
  signalProfile,
} from './client.js';

const profiling = process.argv.includes('--profile');
const iterations = 200;
const paths = ['/products', '/reservations', '/reservations/:id'];
const sessions = [];

async function round(clients, count) {
  const stats = paths.map(() => ({ times: [], errors: 0 }));
  const started = performance.now();
  await Promise.all(
    clients.map(async (session, client) => {
      for (let i = client; i < count; i += clients.length) {
        let reservation;
        for (const [step, path] of paths.entries()) {
          const start = performance.now();
          try {
            const res = await request(
              '/api' + path.replace(':id', reservation?.id),
              { headers: session.headers },
            );
            const data = await res.json();
            const ms = performance.now() - start;
            assert.equal(res.status, 200);
            if (step === 0) {
              assert.ok(Array.isArray(data) && data.length === 100);
            } else if (step === 1) {
              assert.ok(
                Array.isArray(data) &&
                  data.length === 100 &&
                  data.every((r) => r.userId === session.id),
              );
              reservation = data[Math.floor(i / clients.length) % data.length];
            } else {
              assert.equal(data.id, reservation.id);
              assert.equal(data.userId, session.id);
            }
            stats[step].times.push(ms);
          } catch (error) {
            if (stats[step].errors++ === 0) console.error(path, error.message);
            process.exitCode = 1;
            break;
          }
        }
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  return { stats, seconds };
}

function compareReads(http, repo) {
  assert.equal(http.errors, 0, 'Failed reservation list requests');
  assert.equal(
    http.times.length,
    iterations,
    'Incomplete reservation list run',
  );
  assert.equal(
    repo.length,
    http.times.length,
    'Repository and HTTP counts differ',
  );
  const sum = (times) => times.reduce((total, ms) => total + ms, 0);
  console.table([
    {
      scope: 'GET /api/reservations',
      count: http.times.length,
      ...latency(http.times),
    },
    { scope: 'findByUserId', count: repo.length, ...latency(repo) },
  ]);
  console.log(
    `Repository share of total list latency: ${((100 * sum(repo)) / sum(http.times)).toFixed(1)}%`,
  );
}

const version = await request('/version');
assert.equal(version.status, 200);
console.log('Build SHA:', (await version.json()).sha);
try {
  for (const clients of profiling ? [10] : [1, 10]) {
    const start = performance.now();
    while (sessions.length < clients)
      sessions.push(await login(`user${sessions.length + 1}@load.example`));
    console.log(
      `Clients: ${clients}; additional logins: ${Math.round(performance.now() - start)} ms`,
    );
    const warmup = performance.now();
    await round(sessions, clients * 5);
    if (process.exitCode) throw new Error('Warm-up failed');
    console.log(`Warm-up: ${Math.round(performance.now() - warmup)} ms`);
    for (let run = 1; run <= 3; run++) {
      console.log(`Clients: ${clients}; run: ${run}; latency in ms`);
      if (profiling) await signalProfile('start', run);
      const { stats, seconds } = await round(sessions, iterations);
      const repo = profiling && (await signalProfile('stop', run));
      printRound(paths, stats, seconds);
      if (profiling) compareReads(stats[paths.indexOf('/reservations')], repo);
    }
  }
} finally {
  for (const { headers } of sessions) {
    const res = await request('/api/auth/logout', {
      method: 'POST',
      headers: { ...headers, origin },
    });
    assert.equal(res.status, 204);
  }
}
