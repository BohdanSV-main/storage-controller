import assert from 'node:assert/strict';
import { once } from 'node:events';

export const origin = process.argv[2];

export async function signalProfile(action, run, clients) {
  const reply = once(process, 'message');
  process.send({ action, run, clients });
  const [result] = await reply;
  if (result.error) throw new Error(result.error);
  return result.times;
}

export function request(path, options) {
  return fetch(origin + path, {
    signal: AbortSignal.timeout(15000),
    ...options,
  });
}

export async function login(email) {
  const res = await request('/api/auth/login', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({
      email,
      password: 'Load-test-123!',
    }),
  });
  assert.equal(res.status, 200, 'Login failed; run npm run load:prepare');
  const user = await res.json();
  const cookie = res.headers
    .getSetCookie()
    .find((value) => value.startsWith('sessionId='));
  assert.ok(cookie, 'Missing session cookie');
  return {
    id: user.id,
    role: user.role,
    headers: { cookie: cookie.split(';')[0] },
  };
}

export function latency(times) {
  times.sort((a, b) => a - b);
  const percentile = (p) =>
    times[Math.ceil(p * times.length) - 1]?.toFixed(1) ?? '-';
  return { p50: percentile(0.5), p95: percentile(0.95), p99: percentile(0.99) };
}

export function printRound(paths, stats, seconds) {
  console.table(
    stats.map(({ times, errors }, i) => ({
      route: paths[i],
      requests: times.length + errors,
      errors,
      'ok/s': +(times.length / seconds).toFixed(1),
      ...latency(times),
    })),
  );
}
