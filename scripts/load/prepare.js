import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import argon2 from 'argon2';
import pg from 'pg';

import { testEnv } from './database.js';

const { DATABASE_URL } = await testEnv();
const db = new pg.Client({ connectionString: DATABASE_URL });
await db.connect();
try {
  execFileSync(
    process.execPath,
    [
      'node_modules/prisma/build/index.js',
      'migrate',
      'deploy',
      '--config',
      'prisma7.config.ts',
    ],
    {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      env: { ...process.env, DATABASE_URL },
      stdio: 'inherit',
    },
  );

  const hash = await argon2.hash('Load-test-123!');
  const seed = await readFile(
    new URL('./fixtures.sql', import.meta.url),
    'utf8',
  );
  await db.query('BEGIN');
  await db.query('SET LOCAL search_path TO public');
  await db.query(
    'TRUNCATE "ReservationIdempotencyKey", "Reservation", "Session", "Stock", "Product", "User" RESTART IDENTITY',
  );
  await db.query(
    `
    INSERT INTO "User" (name, email, "passwordHash", role)
    SELECT 'User ' || n, 'user' || n || '@load.example', $1, 'USER'
    FROM generate_series(1, 20) n ORDER BY n`,
    [hash],
  );
  await db.query(
    `INSERT INTO "User" (name, email, "passwordHash", role)
    VALUES ('Worker', 'worker@load.example', $1, 'WORKER')`,
    [hash],
  );
  await db.query(seed);
  await db.query('COMMIT');
  console.log(
    'Load fixtures ready: 20 users, 1 worker, 100 products, 2000 reservations.',
  );
} catch (error) {
  await db.query('ROLLBACK');
  throw error;
} finally {
  await db.end();
}
