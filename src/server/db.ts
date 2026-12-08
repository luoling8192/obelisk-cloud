import { fileURLToPath } from 'node:url';

import { drizzle } from 'drizzle-orm/node-postgres';
import type { NodePgDatabase } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';

import * as schema from './schema.ts';

export type Database = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

/** SQL migrations made by drizzle-kit from schema.ts; they run at start. */
export const MIGRATIONS_DIR = fileURLToPath(new URL('../../drizzle', import.meta.url));

export interface OpenDatabase { db: Database; close: () => Promise<void> }

/** Connects to Postgres and brings its schema up to date. */
export async function openDatabase(url: string, { max = 10 }: { max?: number } = {}): Promise<OpenDatabase> {
  const pool = new pg.Pool({ connectionString: url, max });
  // An idle connection that the server drops must not take the process down.
  pool.on('error', (error) => console.error('postgres pool:', error.message));
  const db = drizzle(pool, { schema });
  await migrate(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db, close: () => pool.end() };
}

/**
 * An in-process Postgres (PGlite) for tests that need no server. It has one
 * connection, so it cannot show races between connections; tests that need
 * those run against a real server.
 */
export async function openMemoryDatabase(): Promise<OpenDatabase> {
  const { PGlite } = await import('@electric-sql/pglite');
  const { drizzle: drizzlePglite } = await import('drizzle-orm/pglite');
  const { migrate: migratePglite } = await import('drizzle-orm/pglite/migrator');
  const client = new PGlite();
  const db = drizzlePglite(client, { schema });
  await migratePglite(db, { migrationsFolder: MIGRATIONS_DIR });
  return { db: db as unknown as Database, close: () => client.close() };
}
