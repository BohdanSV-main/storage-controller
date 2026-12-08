import { channel } from 'node:diagnostics_channel';
import { mkdir, writeFile } from 'node:fs/promises';

export function traceWrites(app, shared) {
  const requests = new Map();
  const topic = channel('komora.tx.attempt');
  const record = ({ processId, ...attempt }) =>
    requests.get(processId)?.attempts.push(attempt);
  topic.subscribe(record);
  app.addHook('onRequest', async (req) => {
    const round = req.headers['x-load-round'];
    if (!round || !round.includes('/run ')) return;
    requests.set(req.id, {
      processId: req.id,
      round,
      operation: req.url.endsWith('/cancel') ? 'cancel' : 'create',
      attempts: [],
    });
  });
  app.addHook('onResponse', async (req, reply) => {
    const row = requests.get(req.id);
    if (row) row.status = reply.statusCode;
  });
  return async (sha) => {
    topic.unsubscribe(record);
    const rows = [...requests.values()];
    await mkdir('reports/profile', { recursive: true });
    const mode = shared ? 'shared' : 'distributed';
    const file = shared
      ? 'reports/profile/write-attempts-shared.json'
      : 'reports/profile/write-attempts.json';
    await writeFile(
      file,
      JSON.stringify({ sha, mode, requests: rows }, null, 2),
    );
    console.log('Transaction attempts:', file);
    const totals = new Map();
    for (const row of rows) {
      const last = row.attempts.at(-1);
      const clients = row.round.split('/')[0];
      const outcome = {
        clients: Number(clients),
        operation: row.operation,
        status: row.status,
        attempt: last?.attempt,
        name: last?.name,
        code: last?.code,
        kind: last?.kind,
      };
      const key = JSON.stringify(outcome);
      const group = totals.get(key);
      if (group) group.requests++;
      else totals.set(key, { ...outcome, requests: 1 });
    }
    console.table([...totals.values()]);
  };
}
