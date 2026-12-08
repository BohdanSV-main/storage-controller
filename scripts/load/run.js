import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Session } from 'node:inspector/promises';
import { testEnv } from './database.js';
import { traceWrites } from './trace-writes.js';

const origin = 'http://127.0.0.1:3105';
Object.assign(process.env, await testEnv(), {
  APP_ORIGIN: origin,
  DATA_SOURCE: 'postgres',
  LOG_LEVEL: 'warn',
});
const { createApp } = await import('../../dist/create-app.js');
const { readConfig } = await import('../../dist/config.js');
const sha = (await readFile('dist/version.txt', 'utf8')).trim();
const profiling = process.argv.includes('--profile');
const write = process.argv.includes('--write');
const shared = process.argv.includes('--shared');
const mode = shared ? 'shared' : 'distributed';
const measurements = [];
let repoTimes;
function timeReads(repo) {
  return {
    ...repo,
    async findByUserId(id) {
      const samples = repoTimes;
      if (!samples) return repo.findByUserId(id);
      const started = performance.now();
      const rows = await repo.findByUserId(id);
      samples.push(performance.now() - started);
      return rows;
    },
  };
}

const app = await createApp(
  sha,
  readConfig(),
  profiling && !write ? timeReads : undefined,
);
const inspector = new Session();
let timer;
let peakRss;
let start;
let cpu;

function sampleRss() {
  peakRss = Math.max(peakRss, process.memoryUsage.rss());
}

async function startProfile() {
  await inspector.post('Profiler.start');
  peakRss = process.memoryUsage.rss();
  timer = setInterval(sampleRss, 100);
  start = performance.now();
  cpu = process.cpuUsage();
  if (!write) repoTimes = [];
}

async function stopProfile(run, clients) {
  const times = repoTimes;
  repoTimes = undefined;
  const used = process.cpuUsage(cpu);
  const elapsed = Math.round(performance.now() - start);
  clearInterval(timer);
  sampleRss();
  const { profile } = await inspector.post('Profiler.stop');
  const name = write ? `write-${mode}-${clients}` : 'read';
  const file = `reports/profile/${name}-${process.pid}-${run}.cpuprofile`;
  await writeFile(file, JSON.stringify(profile));
  const cpuMs = Math.round((used.user + used.system) / 1000);
  const rssMiB = Number((peakRss / 1024 ** 2).toFixed(1));
  if (write)
    measurements.push({
      clients,
      run,
      elapsedMs: elapsed,
      cpuMs,
      peakRssMiB: rssMiB,
      file,
    });
  console.log(
    `Run ${run}: ${elapsed} ms, CPU ${cpuMs} ms, peak RSS ${rssMiB} MiB, ${file}`,
  );
  return times;
}

try {
  const trace = process.argv.includes('--trace-writes')
    ? traceWrites(app, shared)
    : undefined;
  await app.listen({ host: '127.0.0.1', port: 3105 });
  const args = [origin];
  if (shared) args.push('--shared');
  if (profiling) {
    await mkdir('reports/profile', { recursive: true });
    inspector.connect();
    await inspector.post('Profiler.enable');
    args.push('--profile');
  }
  let script = 'read';
  if (write) script = 'write';
  if (process.argv.includes('--warehouse')) script = 'warehouse';
  const client = fork(`scripts/load/${script}.js`, args);
  if (profiling) {
    client.on('message', async ({ action, run, clients }) => {
      try {
        if (action === 'start') {
          await startProfile();
          client.send({});
        } else {
          client.send({ times: await stopProfile(run, clients) });
        }
      } catch (error) {
        client.send({ error: error.message });
      }
    });
  }
  const [code] = await once(client, 'exit');
  if (write && profiling) {
    await writeFile(
      `reports/profile/write-${mode}-${process.pid}.json`,
      JSON.stringify({ sha, mode, measurements }, null, 2) + '\n',
    );
  }
  if (trace) await trace(sha);
  process.exitCode = code ?? 1;
} finally {
  clearInterval(timer);
  if (profiling) inspector.disconnect();
  await app.close();
}
