// Copies a server's SQLite metadata (cloud.sqlite) into Postgres, once, when moving a deployment.
// Chunk bodies stay where they are (OBC_DATA_DIR/blobs); only the rows move. Ids and sequence
// numbers are kept, so every client's cursor and token stays valid.
//
//   DATABASE_URL=postgres://... node scripts/migrate-from-sqlite.ts /data/cloud.sqlite
//
// It refuses to write into a database that already has accounts, and runs in one transaction.

import { DatabaseSync } from 'node:sqlite';

import { sql } from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';

import { openDatabase } from '../src/server/db.ts';
import type { Tx } from '../src/server/db.ts';
import { chunks, hosts, invites, loginCodes, members, spaces, streams, tokens, users } from '../src/server/schema.ts';

const [sqlitePath] = process.argv.slice(2);
const url = process.env['DATABASE_URL'];
if (!sqlitePath || !url) {
  console.error('usage: DATABASE_URL=postgres://... node scripts/migrate-from-sqlite.ts <cloud.sqlite>');
  process.exit(2);
}

const source = new DatabaseSync(sqlitePath, { readOnly: true });
const rows = (query: string) => source.prepare(query).all() as Record<string, unknown>[];
const text = (v: unknown) => (v === null || v === undefined ? null : String(v));
const num = (v: unknown) => Number(v);

const { db, close } = await openDatabase(url, { max: 1 });
try {
  const counts = await db.transaction(async (tx) => {
    const [existing] = await tx.select({ n: sql<number>`count(*)::int` }).from(users);
    if ((existing?.n ?? 0) > 0) throw new Error('the Postgres database already has accounts; refusing to merge into it');

    const copy = async <T extends PgTable>(table: T, values: Record<string, unknown>[]) => {
      for (let i = 0; i < values.length; i += 500) await (tx as Tx).insert(table).values(values.slice(i, i + 500) as never);
      return values.length;
    };
    const result: Record<string, number> = {};
    // Parents before children, so every foreign key finds its row.
    result['users'] = await copy(users, rows('SELECT * FROM users').map((r) => ({
      id: text(r['id']), name: text(r['name']), keyCheck: text(r['key_check']), createdAt: text(r['created_at']),
    })));
    result['hosts'] = await copy(hosts, rows('SELECT * FROM hosts').map((r) => ({
      id: text(r['id']), userId: text(r['user_id']), name: text(r['name']), createdAt: text(r['created_at']),
    })));
    result['tokens'] = await copy(tokens, rows('SELECT * FROM tokens').map((r) => ({
      tokenHash: text(r['token_hash']), userId: text(r['user_id']), hostId: text(r['host_id']), createdAt: text(r['created_at']),
    })));
    result['login_codes'] = await copy(loginCodes, rows('SELECT * FROM login_codes WHERE expires_at > ' + Date.now()).map((r) => ({
      codeHash: text(r['code_hash']), userId: text(r['user_id']), expiresAt: num(r['expires_at']), wrappedKey: text(r['wrapped_key']),
    })));
    result['spaces'] = await copy(spaces, rows('SELECT * FROM spaces').map((r) => ({
      id: text(r['id']), kind: text(r['kind']), name: text(r['name']), ownerId: text(r['owner_id']), createdAt: text(r['created_at']),
    })));
    result['members'] = await copy(members, rows('SELECT * FROM members').map((r) => ({
      spaceId: text(r['space_id']), userId: text(r['user_id']), role: text(r['role']), wrappedKey: text(r['wrapped_key']),
    })));
    result['invites'] = await copy(invites, rows('SELECT * FROM invites').map((r) => ({
      codeHash: text(r['code_hash']), spaceId: text(r['space_id']), createdBy: text(r['created_by']),
      expiresAt: num(r['expires_at']), usedBy: text(r['used_by']), wrappedKey: text(r['wrapped_key']),
    })));
    result['streams'] = await copy(streams, rows('SELECT * FROM streams ORDER BY id').map((r) => ({
      id: num(r['id']), spaceId: text(r['space_id']), hostId: text(r['host_id']), provider: text(r['provider']), path: text(r['path']),
      gen: num(r['gen']), size: num(r['size']), project: text(r['project']),
    })));
    result['chunks'] = await copy(chunks, rows('SELECT * FROM chunks ORDER BY seq').map((r) => ({
      seq: num(r['seq']), spaceId: text(r['space_id']), streamId: num(r['stream_id']), gen: num(r['gen']), offset: num(r['offset']),
      rawLen: num(r['raw_len']), codec: text(r['codec']), enc: text(r['enc']), keyId: text(r['key_id']), meta: text(r['meta']),
      blobKey: text(r['blob_key']), blobLen: num(r['blob_len']), createdAt: text(r['created_at']),
    })));
    // Rows were inserted with their own ids; move the sequences past them so new rows do not collide.
    await tx.execute(sql`SELECT setval(pg_get_serial_sequence('streams', 'id'), GREATEST((SELECT MAX(id) FROM streams), 1), (SELECT COUNT(*) > 0 FROM streams))`);
    // Chunk numbers are what clients keep as cursors. SQLite remembers the highest number it ever
    // handed out (sqlite_sequence), also after a purge deleted those chunks; start above that, or
    // new chunks would reuse numbers that clients have already passed and never be pulled.
    const [highWater] = rows("SELECT seq FROM sqlite_sequence WHERE name = 'chunks'");
    const lastSeq = Math.max(num(highWater?.['seq'] ?? 0), ...rows('SELECT MAX(seq) AS seq FROM chunks').map((r) => num(r['seq'] ?? 0)));
    await tx.execute(lastSeq > 0
      ? sql`SELECT setval(pg_get_serial_sequence('chunks', 'seq'), ${lastSeq}, true)`
      : sql`SELECT setval(pg_get_serial_sequence('chunks', 'seq'), 1, false)`);
    return result;
  });
  for (const [table, n] of Object.entries(counts)) console.log(`${table.padEnd(12)} ${n}`);
  console.log('Copied. Point the server at DATABASE_URL and keep OBC_DATA_DIR for the chunk bodies.');
} finally {
  await close();
  source.close();
}
