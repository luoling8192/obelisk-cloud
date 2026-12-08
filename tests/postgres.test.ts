// Behavior that depends on Postgres itself: several connections writing at once, and moving
// an existing SQLite deployment over. These need a real server (OBC_TEST_DATABASE_URL);
// PGlite has one connection and would serialize everything.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { sql } from 'drizzle-orm';

import { createApi, login, register } from '../src/client/api.ts';
import { keyCheck, newKey } from '../src/protocol/crypto.ts';
import { encodeFrame } from '../src/protocol/frames.ts';
import type { ChunkHeader } from '../src/protocol/types.ts';
import { createApp } from '../src/server/app.ts';
import { createFsBlobStore } from '../src/server/blobstore.ts';
import type { OpenDatabase } from '../src/server/db.ts';
import { chunks, streams, users } from '../src/server/schema.ts';
import { openTestDatabase, SERVER_URL } from './database.ts';

const skip = SERVER_URL ? false : 'set OBC_TEST_DATABASE_URL to a Postgres server';
const wrapped = () => randomBytes(48).toString('base64');

let tmp: string;
let database: OpenDatabase & { url?: string };
let server: ReturnType<typeof createServer>;
let url: string;

before(async () => {
  if (skip) return;
  tmp = mkdtempSync(join(tmpdir(), 'obc-pg-'));
  database = await openTestDatabase();
  const handle = createApp({ db: database.db, blobs: createFsBlobStore(join(tmp, 'blobs')), allowPlaintext: true });
  server = createServer((req, res) => { void handle(req, res); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  if (skip) return;
  await new Promise((done) => server.close(done));
  await database.close();
  rmSync(tmp, { recursive: true, force: true });
});

const frame = (path: string, text: string) => {
  const header: ChunkHeader = {
    v: 2, provider: 'claude', path, gen: 1, offset: 0, rawLen: Buffer.byteLength(text), codec: 'none', enc: 'none', blobLen: Buffer.byteLength(text),
  };
  return encodeFrame(header, Buffer.from(text));
};

async function signIn(name: string) {
  const first = await register(url, { name, hostName: 'one', hostId: randomUUID(), keyCheck: keyCheck(newKey()) });
  const { code } = await createApi(url, first.token).loginCode(wrapped());
  const second = await login(url, { code, hostName: 'two', hostId: randomUUID() });
  const { code: third } = await createApi(url, first.token).loginCode(wrapped());
  const puller = await login(url, { code: third, hostName: 'three', hostId: randomUUID() });
  return { space: first.personalSpaceId, a: createApi(url, first.token), b: createApi(url, second.token), c: createApi(url, puller.token) };
}

test('a puller sees every chunk while two machines push at once', { skip }, async () => {
  const { space, a, b, c } = await signIn('racer');
  const seen = new Set<string>();
  let cursor = 0;
  let pushing = true;
  const pulling = (async () => {
    // Pull continuously while the pushes land; a cursor that jumps past an uncommitted chunk loses it for good.
    while (pushing) {
      const page = await c.pull(space, cursor);
      for (const { header } of page.chunks) seen.add(`${header.hostName}:${header.path}`);
      cursor = page.cursor;
    }
  })();
  const pushes = (api: typeof a, who: string) => Promise.all(
    Array.from({ length: 40 }, (_, i) => api.push(space, frame(`projects/p/${who}-${i}.jsonl`, `${who} line ${i}\n`))),
  );
  const results = (await Promise.all([pushes(a, 'a'), pushes(b, 'b')])).flat(2);
  assert.ok(results.every((r) => r.ok), 'every push is accepted');
  pushing = false;
  await pulling;
  for (;;) {
    const page = await c.pull(space, cursor);
    for (const { header } of page.chunks) seen.add(`${header.hostName}:${header.path}`);
    cursor = page.cursor;
    if (!page.more) break;
  }
  assert.equal(seen.size, 80, 'no chunk was skipped by the moving cursor');
});

test('a login code and an invite each work once, even when used at the same moment', { skip }, async () => {
  const owner = await register(url, { name: 'owner', hostName: 'one', hostId: randomUUID(), keyCheck: keyCheck(newKey()) });
  const api = createApi(url, owner.token);
  const { code } = await api.loginCode(wrapped());
  const logins = await Promise.allSettled(Array.from({ length: 5 }, () => login(url, { code, hostName: 'x', hostId: randomUUID() })));
  assert.equal(logins.filter((r) => r.status === 'fulfilled').length, 1);

  const teamId = randomUUID();
  await api.createTeam({ id: teamId, name: 'core', wrappedKey: wrapped() });
  const invite = await api.invite(teamId, wrapped());
  const joiners = await Promise.all(['j1', 'j2', 'j3'].map((name) =>
    register(url, { name, hostName: 'h', hostId: randomUUID(), keyCheck: keyCheck(newKey()) })));
  const joins = await Promise.allSettled(joiners.map((j) => createApi(url, j.token).joinTeam(invite.code)));
  assert.equal(joins.filter((r) => r.status === 'fulfilled').length, 1);

  const names = await Promise.allSettled(Array.from({ length: 4 }, () =>
    register(url, { name: 'same', hostName: 'h', hostId: randomUUID(), keyCheck: keyCheck(newKey()) })));
  assert.equal(names.filter((r) => r.status === 'fulfilled').length, 1, 'one account per name');
  assert.match(String((names.find((r) => r.status === 'rejected') as PromiseRejectedResult).reason), /409/);
});

// The SQLite schema of the server before Postgres, as deployments still have it.
const OLD_SCHEMA = `
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, key_check TEXT);
CREATE TABLE hosts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE tokens (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, host_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE login_codes (code_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, wrapped_key TEXT);
CREATE TABLE spaces (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, owner_id TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE TABLE members (space_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL, wrapped_key TEXT, PRIMARY KEY (space_id, user_id));
CREATE TABLE invites (code_hash TEXT PRIMARY KEY, space_id TEXT NOT NULL, created_by TEXT NOT NULL, expires_at INTEGER NOT NULL, used_by TEXT, wrapped_key TEXT);
CREATE TABLE streams (id INTEGER PRIMARY KEY, space_id TEXT NOT NULL, host_id TEXT NOT NULL, provider TEXT NOT NULL, path TEXT NOT NULL,
  gen INTEGER NOT NULL, size INTEGER NOT NULL, project TEXT, UNIQUE (space_id, host_id, provider, path));
CREATE TABLE chunks (seq INTEGER PRIMARY KEY AUTOINCREMENT, space_id TEXT NOT NULL, stream_id INTEGER NOT NULL, gen INTEGER NOT NULL,
  offset INTEGER NOT NULL, raw_len INTEGER NOT NULL, codec TEXT NOT NULL, enc TEXT NOT NULL, key_id TEXT, blob_key TEXT NOT NULL,
  blob_len INTEGER NOT NULL, created_at TEXT NOT NULL, meta TEXT);
`;

test('an existing SQLite deployment moves to Postgres with its ids and sequence numbers', { skip }, async () => {
  const file = join(tmp, 'cloud.sqlite');
  const old = new DatabaseSync(file);
  old.exec(OLD_SCHEMA);
  const t = '2026-12-05T00:00:00.000Z';
  old.exec(`
    INSERT INTO users VALUES ('u1', 'luoling', '${t}', '${'a'.repeat(32)}');
    INSERT INTO hosts VALUES ('h1', 'u1', 'luoling-ct', '${t}');
    INSERT INTO tokens VALUES ('tokhash', 'u1', 'h1', '${t}');
    INSERT INTO spaces VALUES ('s1', 'personal', 'personal', 'u1', '${t}');
    INSERT INTO members VALUES ('s1', 'u1', 'owner', NULL);
    INSERT INTO streams VALUES (7, 's1', 'h1', 'claude', '${'f'.repeat(64)}', 1, 5000000000, NULL);
    INSERT INTO chunks VALUES (41, 's1', 7, 1, 4999999990, 10, 'zstd', 'aes-256-gcm', 'k', 'blob', 20, '${t}', 'm');
    INSERT INTO chunks VALUES (50, 's1', 7, 1, 5000000000, 10, 'zstd', 'aes-256-gcm', 'k', 'blob2', 20, '${t}', 'm');
    DELETE FROM chunks WHERE seq = 50;
  `);
  old.close();

  const target = await openTestDatabase();
  try {
    execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/migrate-from-sqlite.ts', file], {
      env: { ...process.env, DATABASE_URL: target.url! }, encoding: 'utf8',
    });
    const [user] = await target.db.select().from(users);
    assert.equal(user?.name, 'luoling');
    const [stream] = await target.db.select().from(streams);
    assert.equal(stream?.size, 5_000_000_000, 'sizes past 2^32 survive');
    const [next] = await target.db.insert(chunks).values({
      spaceId: 's1', streamId: 7, gen: 1, offset: 5_000_000_000, rawLen: 1, codec: 'none', enc: 'none', blobKey: 'b2', blobLen: 1, createdAt: t,
    }).returning({ seq: chunks.seq });
    assert.equal(next?.seq, 51, 'new chunks number after every number SQLite ever gave out, purged ones included, so client cursors stay valid');

    assert.throws(() => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/migrate-from-sqlite.ts', file], {
      env: { ...process.env, DATABASE_URL: target.url! }, stdio: 'pipe',
    }), /already has accounts/, 'it refuses to run twice');
    const [{ n } = { n: 0 }] = await target.db.select({ n: sql<number>`count(*)::int` }).from(users);
    assert.equal(n, 1);
  } finally {
    await target.close();
  }
});

test('purging never deletes a file that another space is storing at the same moment', { skip }, async () => {
  const left = await signIn('left');
  const right = await signIn('right');
  for (let i = 0; i < 25; i++) {
    const text = `shared body ${i}\n`;
    await left.a.push(left.space, frame(`projects/p/shared-${i}.jsonl`, text));
    // The same bytes go to another space while the first space is purged.
    await Promise.all([right.a.push(right.space, frame(`projects/p/copy-${i}.jsonl`, text)), left.a.purge(left.space)]);
  }
  let cursor = 0;
  let received = 0;
  for (;;) {
    const page = await right.c.pull(right.space, cursor); // throws when a chunk's file is gone
    received += page.chunks.length;
    cursor = page.cursor;
    if (!page.more) break;
  }
  assert.equal(received, 25);
});
