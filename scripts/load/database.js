import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';

export async function testEnv() {
  const env = parseEnv(await readFile('.env.test', 'utf8'));
  const url = new URL(env.DATABASE_URL);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.pathname !== '/storage_controller_test' ||
    (url.search && url.search !== '?schema=public')
  ) {
    throw new Error('Expected a database in .env.test');
  }
  return env;
}
