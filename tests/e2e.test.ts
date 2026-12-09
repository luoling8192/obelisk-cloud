import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import { createApi, login, register } from '../src/client/api.ts';
import type { Context } from '../src/client/context.ts';
import { loadConfig, mirrorRoot, saveConfig } from '../src/client/context.ts';
import { accountKeyOf, spaceKeyOf } from '../src/client/keys.ts';
import { tryLock } from '../src/client/lock.ts';
import { runSync } from '../src/client/sync.ts';
import {
  keyCheck, newKey, spaceCipher, unwrapFromTransfer, wrapForSelf, wrapForTransfer,
} from '../src/protocol/crypto.ts';
import { encodeFrame } from '../src/protocol/frames.ts';
import { createApp } from '../src/server/app.ts';
import { createFsBlobStore } from '../src/server/blobstore.ts';
import type { OpenDatabase } from '../src/server/db.ts';
import { dumpRows, openTestDatabase } from './database.ts';

const SECRET = 'let-me-in';
const SESSION_A = '11111111-1111-4111-8111-111111111111';
const SESSION_S = '22222222-2222-4222-8222-222222222222';
const SESSION_X = '33333333-3333-4333-8333-333333333333';
const ALPHA = `projects/-work-alpha/${SESSION_A}.jsonl`;
const ALPHA_AGENT = `projects/-work-alpha/${SESSION_A}/subagents/agent-a1.jsonl`;
const ALPHA_META = `projects/-work-alpha/${SESSION_A}/subagents/agent-a1.meta.json`;
const SECRET_FILE = `projects/-work-secret/${SESSION_S}.jsonl`;
const LOCAL_ONLY = `projects/-work-private/${SESSION_X}.jsonl`;
const CODEX = 'sessions/2026/12/01/rollout-2026-12-01T10-00-00-44444444-4444-4444-8444-444444444444.jsonl';

let tmp: string;
let server: ReturnType<typeof createServer>;
let url: string;
let database: OpenDatabase;

interface Machine { ctx: Context; name: string }

function machine(name: string): Machine {
  const home = join(tmp, name);
  const ctx: Context = {
    cloudHome: join(home, '.obelisk', 'cloud'),
    roots: { claude: join(home, '.claude'), codex: join(home, '.codex') },
    obeliskSettingsPath: join(home, '.obelisk', 'settings.json'),
  };
  mkdirSync(ctx.roots.claude, { recursive: true });
  return { ctx, name };
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const line = (cwd: string, text: string) => JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: text } }) + '\n';

function mirrored(m: Machine, relative: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const entry of existsSync(dir) ? readdirSync(dir, { withFileTypes: true }) : []) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (child.endsWith(`/${relative}`)) found.push(child);
    }
  };
  walk(mirrorRoot(m.ctx));
  return found;
}

function onlyMirror(m: Machine, relative: string): string {
  const found = mirrored(m, relative);
  assert.equal(found.length, 1, `${m.name} should mirror ${relative} exactly once, found ${found.length}`);
  return found[0]!;
}

async function signUp(m: Machine, name: string): Promise<void> {
  const config = loadConfig(m.ctx);
  const key = newKey();
  const auth = await register(url, { name, hostName: m.name, hostId: config.hostId, secret: SECRET, keyCheck: keyCheck(key) });
  saveConfig(m.ctx, {
    ...config, hostName: m.name, server: url, token: auth.token, user: auth.user, personalSpaceId: auth.personalSpaceId,
    accountKey: key.toString('base64'),
  });
}

const apiOf = (m: Machine) => {
  const config = loadConfig(m.ctx);
  return createApi(config.server!, config.token!);
};

let a: Machine;
let b: Machine;
let c: Machine;

before(async () => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'obc-e2e-')));
  database = await openTestDatabase();
  const handle = createApp({ db: database.db, blobs: createFsBlobStore(join(tmp, 'blobs')), registrationSecret: SECRET });
  server = createServer((req, res) => { void handle(req, res); });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  a = machine('alice-laptop');
  b = machine('alice-desktop');
  c = machine('bob-laptop');

  write(a.ctx.roots.claude, ALPHA, line('/work/alpha', 'first question') + line('/work/alpha', 'second question'));
  write(a.ctx.roots.claude, ALPHA_AGENT, line('/work/alpha', 'subagent task'));
  write(a.ctx.roots.claude, ALPHA_META, JSON.stringify({ agentType: 'Explore' }));
  write(a.ctx.roots.claude, SECRET_FILE, line('/work/secret', 'the launch codes'));
  write(a.ctx.roots.claude, LOCAL_ONLY, line('/work/private', 'never leaves'));
  write(a.ctx.roots.claude, 'projects/-work-alpha/memory/MEMORY.md', 'local notes');
  write(a.ctx.roots.codex, CODEX, JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/alpha' } }) + '\n');
});

after(async () => {
  await new Promise((done) => server.close(done));
  await database.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('registration needs the secret', async () => {
  await assert.rejects(register(url, { name: 'eve', hostName: 'x', hostId: crypto.randomUUID(), secret: 'wrong', keyCheck: keyCheck(newKey()) }), /403/);
});

test('a second machine of the same account sees the first machine\'s history', async () => {
  await signUp(a, 'alice');
  const config = loadConfig(a.ctx);
  saveConfig(a.ctx, { ...config, excludes: ['/work/private'] });

  const first = await runSync(a.ctx);
  assert.equal(first.pushed?.files, 5);

  const transfer = wrapForTransfer(accountKeyOf(loadConfig(a.ctx)), 'login');
  const { code } = await apiOf(a).loginCode(transfer.wrapped);
  const bConfig = loadConfig(b.ctx);
  const auth = await login(url, { code, hostName: b.name, hostId: bConfig.hostId });
  assert.throws(() => unwrapFromTransfer('A'.repeat(26), auth.wrappedKey!, 'login'), /decryption failed/, 'the code alone does not open the key');
  saveConfig(b.ctx, {
    ...bConfig, hostName: b.name, server: url, token: auth.token, user: auth.user, personalSpaceId: auth.personalSpaceId,
    accountKey: unwrapFromTransfer(transfer.secret, auth.wrappedKey!, 'login').toString('base64'),
  });
  await assert.rejects(login(url, { code, hostName: 'again', hostId: crypto.randomUUID() }), /403/, 'a login code works once');

  const pulled = await runSync(b.ctx);
  assert.equal(pulled.pulled?.chunks, 5);
  for (const [root, path] of [[a.ctx.roots.claude, ALPHA], [a.ctx.roots.claude, ALPHA_AGENT], [a.ctx.roots.claude, ALPHA_META],
    [a.ctx.roots.claude, SECRET_FILE], [a.ctx.roots.codex, CODEX]] as const) {
    assert.equal(readFileSync(onlyMirror(b, path), 'utf8'), readFileSync(join(root, path), 'utf8'), path);
  }
  assert.equal(mirrored(b, LOCAL_ONLY).length, 0, 'an excluded project is not uploaded');
  assert.equal(mirrored(b, 'memory/MEMORY.md').length, 0, 'memory notes stay local');
  assert.match(onlyMirror(b, ALPHA), /mirror\/personal\/alice@alice-laptop-[0-9a-f]{8}\/claude\//);

  const settings = JSON.parse(readFileSync(b.ctx.obeliskSettingsPath, 'utf8')) as { providerRoots: Record<string, string[]> };
  assert.equal(settings.providerRoots['claude']![0], b.ctx.roots.claude, 'the local root stays first');
  assert.equal(settings.providerRoots['claude']!.length, 2);
  assert.equal(settings.providerRoots['codex']!.length, 2);

  assert.equal((await runSync(a.ctx)).pushed?.chunks, 0, 'nothing new means nothing uploaded');
  assert.equal(mirrored(a, ALPHA).length, 0, 'a machine does not download its own history');
});

test('appended lines arrive, a half-written line waits', async () => {
  const source = join(a.ctx.roots.claude, ALPHA);
  const complete = readFileSync(source, 'utf8') + line('/work/alpha', 'third question');
  appendFileSync(source, line('/work/alpha', 'third question') + '{"type":"assistant","cut');
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA), 'utf8'), complete);

  appendFileSync(source, ' off"}\n');
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA), 'utf8'), readFileSync(source, 'utf8'));
});

test('a rewritten file replaces its mirror', async () => {
  const source = join(a.ctx.roots.claude, SECRET_FILE);
  writeFileSync(source, line('/work/secret', 'rewritten and shorter'));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, SECRET_FILE), 'utf8'), readFileSync(source, 'utf8'));

  writeFileSync(join(a.ctx.roots.claude, ALPHA_META), JSON.stringify({ agentType: 'Plan' }));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA_META), 'utf8'), '{"agentType":"Plan"}');
});

test('a team member sees shared projects only', async () => {
  await signUp(c, 'bob');
  const teamKey = newKey();
  const teamId = crypto.randomUUID();
  const aliceKey = accountKeyOf(loadConfig(a.ctx));
  const bobKey = accountKeyOf(loadConfig(c.ctx));
  const team = await apiOf(a).createTeam({ id: teamId, name: 'core', wrappedKey: wrapForSelf(aliceKey, teamId, teamKey) });
  const invite = wrapForTransfer(teamKey, 'invite');
  await assert.rejects(apiOf(c).invite(team.id, invite.wrapped), /404/, 'a non-member cannot see the team');
  await assert.rejects(apiOf(c).pull(team.id, 0), /404/);
  const { code } = await apiOf(a).invite(team.id, invite.wrapped);
  const joined = await apiOf(c).joinTeam(code);
  await apiOf(c).setMyKey(team.id, wrapForSelf(bobKey, team.id, unwrapFromTransfer(invite.secret, joined.wrappedKey!, 'invite')));
  await assert.rejects(apiOf(a).joinTeam(code), /403/, 'an invite works once');
  await assert.rejects(apiOf(c).invite(team.id, invite.wrapped), /403/, 'only the owner invites');
  const bobsView = (await apiOf(c).me()).spaces.find((space) => space.id === team.id)!;
  assert.deepEqual(spaceKeyOf(bobKey, bobsView), teamKey, 'the member reads the team key back with their own account key');
  assert.throws(() => spaceKeyOf(aliceKey, bobsView), /decryption failed/, 'one member\'s stored copy is useless to another account');

  const config = loadConfig(a.ctx);
  saveConfig(a.ctx, { ...config, shares: [{ project: '/work/alpha', spaceId: team.id }] });
  await runSync(a.ctx);
  await runSync(c.ctx);

  assert.equal(readFileSync(onlyMirror(c, ALPHA), 'utf8'), readFileSync(join(a.ctx.roots.claude, ALPHA), 'utf8'));
  assert.equal(readFileSync(onlyMirror(c, CODEX), 'utf8'), readFileSync(join(a.ctx.roots.codex, CODEX), 'utf8'));
  assert.equal(mirrored(c, ALPHA_AGENT).length, 1, 'files beside a session follow the session');
  assert.equal(mirrored(c, SECRET_FILE).length, 0, 'an unshared project stays out of the team');
  assert.match(onlyMirror(c, ALPHA), /mirror\/team-core-[0-9a-f]{8}\/alice@alice-laptop-/);
  await assert.rejects(apiOf(c).pull(loadConfig(a.ctx).personalSpaceId!, 0), /404/, 'a personal space is private');

  await runSync(b.ctx);
  assert.equal(mirrored(b, ALPHA).length, 1, 'the owner\'s other machine does not get a second copy through the team');

  write(c.ctx.roots.claude, `projects/-srv-alpha/${SESSION_X}.jsonl`, line('/srv/alpha', 'bob at work'));
  const bobConfig = loadConfig(c.ctx);
  saveConfig(c.ctx, { ...bobConfig, shares: [{ project: '/srv', spaceId: team.id }] });
  await runSync(c.ctx);
  await runSync(a.ctx);
  assert.match(onlyMirror(a, `projects/-srv-alpha/${SESSION_X}.jsonl`), /mirror\/team-core-[0-9a-f]{8}\/bob@bob-laptop-/);
});

test('lost bookkeeping heals without duplicating or corrupting history', async () => {
  rmSync(join(a.ctx.cloudHome, 'state.json'));
  appendFileSync(join(a.ctx.roots.claude, ALPHA), line('/work/alpha', 'after the state was lost'));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA), 'utf8'), readFileSync(join(a.ctx.roots.claude, ALPHA), 'utf8'));

  rmSync(onlyMirror(b, ALPHA_AGENT));
  appendFileSync(join(a.ctx.roots.claude, ALPHA_AGENT), line('/work/alpha', 'more subagent work'));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA_AGENT), 'utf8'), readFileSync(join(a.ctx.roots.claude, ALPHA_AGENT), 'utf8'));
  assert.equal(readFileSync(onlyMirror(b, ALPHA), 'utf8'), readFileSync(join(a.ctx.roots.claude, ALPHA), 'utf8'));
});

test('a quick sync downloads but does not upload', async () => {
  appendFileSync(join(a.ctx.roots.claude, ALPHA), line('/work/alpha', 'written before a quick sync'));
  const quick = await runSync(a.ctx, { quick: true });
  assert.equal(quick.pushed, undefined);
  assert.equal((await runSync(a.ctx, { quick: true })).skipped, 'recent');
});

test('the server holds ciphertext only', async () => {
  const stored: Buffer[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name));
      else stored.push(readFileSync(join(dir, entry.name)));
    }
  };
  walk(join(tmp, 'blobs'));
  stored.push(Buffer.from(await dumpRows(database)));
  assert.ok(stored.length > 10);
  const everything = Buffer.concat(stored);
  for (const secret of ['launch codes', 'first question', 'rewritten and shorter', 'work-alpha', '/work/alpha', 'agent-a1', 'rollout-2026', SESSION_A]) {
    assert.equal(everything.includes(secret), false, `the server stores "${secret}" in the clear`);
  }

  const header = { v: 2, provider: 'claude', path: 'projects/x/y.jsonl', gen: 1, offset: 0, rawLen: 1, codec: 'none', enc: 'none', blobLen: 1 };
  const results = await apiOf(a).push(loadConfig(a.ctx).personalSpaceId!, encodeFrame(header, Buffer.from('x')));
  assert.deepEqual(results, [{ ok: false, error: 'this server accepts end-to-end encrypted chunks only' }]);
});

test('a chunk that was altered, moved, or encrypted with another key is rejected', async () => {
  const config = loadConfig(b.ctx);
  const spaceId = config.personalSpaceId!;
  const cipher = spaceCipher(spaceKeyOf(accountKeyOf(config), { id: spaceId, kind: 'personal' })!);
  const { chunks } = await apiOf(b).pull(spaceId, 0);
  const { header, body } = chunks[0]!;
  const binding = {
    spaceId, hostId: header.hostId, provider: header.provider, pathId: header.path,
    gen: header.gen, offset: header.offset, rawLen: header.rawLen, codec: header.codec,
  };
  assert.ok(cipher.openBody(binding, body).byteLength > 0);
  const flipped = Buffer.from(body);
  flipped[flipped.byteLength - 20]! ^= 1;
  assert.throws(() => cipher.openBody(binding, flipped), /decryption failed/, 'altered bytes');
  assert.throws(() => cipher.openBody({ ...binding, offset: binding.offset + 1 }, body), /decryption failed/, 'moved to another offset');
  assert.throws(() => cipher.openBody({ ...binding, pathId: 'f'.repeat(64) }, body), /decryption failed/, 'moved to another file');
  assert.throws(() => cipher.openBody({ ...binding, spaceId: crypto.randomUUID() }, body), /decryption failed/, 'moved to another space');
  assert.throws(() => spaceCipher(newKey()).openBody(binding, body), /decryption failed/, 'another key');
  assert.throws(() => cipher.openMeta('f'.repeat(64), header.meta!), /decryption failed/, 'a path attached to another file');
});

test('purging deletes an account\'s uploads and the next sync restores them', async () => {
  const spaceId = loadConfig(a.ctx).personalSpaceId!;
  const before = (await apiOf(b).pull(spaceId, 0)).chunks.length;
  assert.ok(before > 0);
  const removed = await apiOf(a).purge(spaceId);
  assert.ok(removed.streams >= 5);
  assert.equal((await apiOf(b).pull(spaceId, 0)).chunks.length, 0);
  rmSync(join(a.ctx.cloudHome, 'state.json'));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(readFileSync(onlyMirror(b, ALPHA), 'utf8'), readFileSync(join(a.ctx.roots.claude, ALPHA), 'utf8'));
});

test('Codex transcripts compressed with zstd sync as they are, frame by frame, and follow their project', async () => {
  const { zstdCompressSync } = await import('node:zlib');
  const path = 'archived_sessions/rollout-2026-11-01T09-00-00-55555555-5555-4555-8555-555555555555.jsonl.zst';
  const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/alpha' } }) + '\n';
  const more = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'compressed question' }] } }) + '\n';
  write(a.ctx.roots.codex, path, '');
  writeFileSync(join(a.ctx.roots.codex, path), zstdCompressSync(Buffer.from(meta)));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.deepEqual(readFileSync(onlyMirror(b, path)), readFileSync(join(a.ctx.roots.codex, path)));

  // Codex appends whole frames; the mirror grows with them and stays byte-identical.
  appendFileSync(join(a.ctx.roots.codex, path), zstdCompressSync(Buffer.from(more)));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.deepEqual(readFileSync(onlyMirror(b, path)), readFileSync(join(a.ctx.roots.codex, path)));

  // Its project is read from the decompressed text, so a shared project's compressed sessions reach the team.
  await runSync(c.ctx);
  assert.deepEqual(readFileSync(onlyMirror(c, path)), readFileSync(join(a.ctx.roots.codex, path)));
});

test('a compressed transcript of an excluded project stays home, however large it decompresses', async () => {
  const { zstdCompressSync } = await import('node:zlib');
  const path = 'archived_sessions/rollout-2026-11-02T09-00-00-66666666-6666-4666-8666-666666666666.jsonl.zst';
  const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: '/work/private' } }) + '\n';
  const filler = JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(1024 * 1024) }] } }) + '\n';
  // About 70 MB once decompressed, a few hundred kilobytes on disk.
  write(a.ctx.roots.codex, path, '');
  writeFileSync(join(a.ctx.roots.codex, path), zstdCompressSync(Buffer.from(meta + filler.repeat(70))));
  await runSync(a.ctx);
  await runSync(b.ctx);
  assert.equal(mirrored(b, path).length, 0);
});

test('purge and sync exclude each other on one machine', async () => {
  const spaceId = loadConfig(a.ctx).personalSpaceId!;
  const statePath = join(a.ctx.cloudHome, 'state.json');
  const release = tryLock(join(a.ctx.cloudHome, 'sync.lock'));
  assert.ok(release, 'the test holds the lock as a running sync would');
  try {
    const before = readFileSync(statePath, 'utf8');
    // A purge started while a sync runs must not delete anything: the sync would write its
    // bookkeeping back afterwards and believe that deleted files are still uploaded.
    // Asynchronous, so this process keeps serving the API the child talks to: a purge that
    // regresses and reaches the server fails the test instead of hanging it.
    const purge = await new Promise<{ status: number | null; stderr: string }>((done) => {
      execFile(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/client/cli.ts', 'purge'], {
        encoding: 'utf8',
        env: {
          ...process.env, OBC_HOME: a.ctx.cloudHome, OBELISK_HOME: dirname(a.ctx.obeliskSettingsPath),
          CLAUDE_CONFIG_DIR: a.ctx.roots.claude, CODEX_HOME: a.ctx.roots.codex,
        },
      }, (error, _stdout, stderr) => done({ status: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stderr }));
    });
    assert.equal(purge.status, 1);
    assert.match(purge.stderr, /a sync is running/);
    assert.equal(readFileSync(statePath, 'utf8'), before, 'bookkeeping is untouched');
    assert.ok((await apiOf(b).pull(spaceId, 0)).chunks.length > 0, 'nothing was deleted on the server');
    // And the other way round: a sync while the lock is held does nothing.
    assert.equal((await runSync(a.ctx)).skipped, 'busy');
  } finally {
    release!();
  }
});

test('a client refuses a file path that would leave the mirror', async () => {
  // A member of a space can encrypt anything, so the receiver checks the decrypted path itself.
  const config = loadConfig(a.ctx);
  const spaceId = config.personalSpaceId!;
  const cipher = spaceCipher(spaceKeyOf(accountKeyOf(config), { id: spaceId, kind: 'personal' })!);
  const path = '../../../.ssh/authorized_keys';
  const pathId = cipher.pathId('claude', path);
  const body = cipher.sealBody({ spaceId, hostId: config.hostId, provider: 'claude', pathId, gen: 1, offset: 0, rawLen: 1, codec: 'none' }, Buffer.from('x'));
  const header = {
    v: 2, provider: 'claude', path: pathId, gen: 1, offset: 0, rawLen: 1, codec: 'none',
    enc: 'aes-256-gcm', keyId: cipher.keyId, meta: cipher.sealMeta(pathId, { path }), blobLen: body.byteLength,
  };
  assert.equal((await apiOf(a).push(spaceId, encodeFrame(header, body)))[0]!.ok, true);
  await assert.rejects(runSync(b.ctx), /unsafe/);
});
