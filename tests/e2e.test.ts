import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import { createApi, login, register } from '../src/client/api.ts';
import type { Context } from '../src/client/context.ts';
import { loadConfig, mirrorRoot, saveConfig } from '../src/client/context.ts';
import { runSync } from '../src/client/sync.ts';
import { encodeFrame } from '../src/protocol/frames.ts';
import { createApp } from '../src/server/app.ts';
import { createFsBlobStore } from '../src/server/blobstore.ts';
import { openDatabase } from '../src/server/db.ts';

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
  const auth = await register(url, { name, hostName: m.name, hostId: config.hostId, secret: SECRET });
  saveConfig(m.ctx, { ...config, hostName: m.name, server: url, token: auth.token, user: auth.user, personalSpaceId: auth.personalSpaceId });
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
  const db = openDatabase(join(tmp, 'cloud.sqlite'));
  const handle = createApp({ db, blobs: createFsBlobStore(join(tmp, 'blobs')), registrationSecret: SECRET });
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
  rmSync(tmp, { recursive: true, force: true });
});

test('registration needs the secret', async () => {
  await assert.rejects(register(url, { name: 'eve', hostName: 'x', hostId: crypto.randomUUID(), secret: 'wrong' }), /403/);
});

test('a second machine of the same account sees the first machine\'s history', async () => {
  await signUp(a, 'alice');
  const config = loadConfig(a.ctx);
  saveConfig(a.ctx, { ...config, excludes: ['/work/private'] });

  const first = await runSync(a.ctx);
  assert.equal(first.pushed?.files, 5);

  const { code } = await apiOf(a).loginCode();
  const bConfig = loadConfig(b.ctx);
  const auth = await login(url, { code, hostName: b.name, hostId: bConfig.hostId });
  saveConfig(b.ctx, { ...bConfig, hostName: b.name, server: url, token: auth.token, user: auth.user, personalSpaceId: auth.personalSpaceId });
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
  const team = await apiOf(a).createTeam('core');
  await assert.rejects(apiOf(c).invite(team.id), /404/, 'a non-member cannot see the team');
  await assert.rejects(apiOf(c).pull(team.id, 0), /404/);
  const { code } = await apiOf(a).invite(team.id);
  await apiOf(c).joinTeam(code);
  await assert.rejects(apiOf(a).joinTeam(code), /403/, 'an invite works once');
  await assert.rejects(apiOf(c).invite(team.id), /403/, 'only the owner invites');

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

test('the server refuses paths that would leave the mirror', async () => {
  const header = { v: 1, provider: 'claude', path: '../../.ssh/authorized_keys', gen: 1, offset: 0, rawLen: 1, codec: 'none', enc: 'none', blobLen: 1 };
  const results = await apiOf(a).push(loadConfig(a.ctx).personalSpaceId!, encodeFrame(header, Buffer.from('x')));
  assert.deepEqual(results, [{ ok: false, error: 'unsafe path' }]);
});

test('a quick sync downloads but does not upload', async () => {
  appendFileSync(join(a.ctx.roots.claude, ALPHA), line('/work/alpha', 'written before a quick sync'));
  const quick = await runSync(a.ctx, { quick: true });
  assert.equal(quick.pushed, undefined);
  assert.equal((await runSync(a.ctx, { quick: true })).skipped, 'recent');
});
