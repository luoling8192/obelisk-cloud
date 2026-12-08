import { randomBytes } from 'node:crypto';

import pg from 'pg';

import { openDatabase, openMemoryDatabase } from '../src/server/db.ts';
import type { OpenDatabase } from '../src/server/db.ts';
import * as schema from '../src/server/schema.ts';

/** A real Postgres server for tests, when one is configured; each test file gets a fresh database on it. */
export const SERVER_URL = process.env['OBC_TEST_DATABASE_URL'];

/** A fresh database: on the configured server, or in process (PGlite) when there is none. */
export async function openTestDatabase(): Promise<OpenDatabase & { url?: string }> {
  if (!SERVER_URL) return openMemoryDatabase();
  const name = `obc_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: SERVER_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(SERVER_URL);
  url.pathname = `/${name}`;
  const opened = await openDatabase(url.toString());
  return {
    ...opened,
    url: url.toString(),
    close: async () => {
      await opened.close();
      const drop = new pg.Client({ connectionString: SERVER_URL });
      await drop.connect();
      await drop.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await drop.end();
    },
  };
}

/** Every row the server stores, as text, to check that none of it is plaintext history. */
export async function dumpRows({ db }: OpenDatabase): Promise<string> {
  const tables = [schema.users, schema.hosts, schema.tokens, schema.loginCodes, schema.spaces, schema.members, schema.invites, schema.streams, schema.chunks];
  const all = await Promise.all(tables.map((table) => db.select().from(table)));
  return JSON.stringify(all);
}
