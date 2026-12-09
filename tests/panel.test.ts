import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { aiNotice, annotateSearch, setAiVisible } from '../src/client/aiview.ts';
import type { Context } from '../src/client/context.ts';
import { loadConfig, loadState, mirrorRoot, saveConfig, saveState } from '../src/client/context.ts';
import { registerMirrorRoots } from '../src/client/obelisk.ts';
import { installShim } from '../src/client/shim.ts';
import { listSources } from '../src/client/sources.ts';
import { listSessions, readSession } from '../src/client/transcripts.ts';
import { startPanel } from '../src/client/ui.ts';

let tmp: string;
let ctx: Context;
const PERSONAL = 'personal/alice@desktop-aaaaaaaa';
const TEAM = 'team-core-bbbbbbbb/bob@laptop-cccccccc';

const jsonl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const CLAUDE_SESSION = jsonl(
  { type: 'summary', summary: 'Fix the login bug' },
  { type: 'user', isMeta: true, cwd: '/work/app', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  { type: 'user', cwd: '/work/app', timestamp: '2026-12-01T10:00:01Z', message: { role: 'user', content: 'Why does login fail?' } },
  { type: 'assistant', cwd: '/work/app', timestamp: '2026-12-01T10:00:02Z', message: { role: 'assistant', content: [
    { type: 'thinking', thinking: 'Look at the auth module.' },
    { type: 'text', text: 'Let me read **auth.ts**.' },
    { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/work/app/auth.ts' } },
  ] } },
  { type: 'user', cwd: '/work/app', timestamp: '2026-12-01T10:00:03Z', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'export const login = () => null;' },
  ] } },
  { type: 'assistant', isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'subagent noise' }] } },
  { type: 'assistant', cwd: '/work/app', timestamp: '2026-12-01T10:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: 'It returns null.' }] } },
  { type: 'user', cwd: '/work/app', timestamp: '2026-12-01T10:01:00Z', message: { role: 'user', content: 'Thanks' } },
);

const CODEX_SESSION = jsonl(
  { timestamp: '2026-12-02T09:00:00Z', type: 'session_meta', payload: { id: 'x', cwd: '/srv/api', timestamp: '2026-12-02T09:00:00Z' } },
  { timestamp: '2026-12-02T09:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] } },
  { timestamp: '2026-12-02T09:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a health check' }] } },
  { timestamp: '2026-12-02T09:00:03Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Need a route.' }] } },
  { timestamp: '2026-12-02T09:00:04Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'call_1' } },
  { timestamp: '2026-12-02T09:00:05Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: 'server.ts' } },
  { timestamp: '2026-12-02T09:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added /health.' }] } },
);

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'obc-panel-')));
  ctx = {
    cloudHome: join(tmp, '.obelisk', 'cloud'),
    roots: { claude: join(tmp, '.claude'), codex: join(tmp, '.codex') },
    obeliskSettingsPath: join(tmp, '.obelisk', 'settings.json'),
  };
  write(join(ctx.roots.claude, 'projects/-work-app/11111111-1111-4111-8111-111111111111.jsonl'), CLAUDE_SESSION);
  write(join(ctx.roots.claude, 'projects/-work-app/11111111-1111-4111-8111-111111111111/subagents/agent-1.jsonl'), CLAUDE_SESSION);
  write(join(ctx.roots.claude, 'projects/-work-app/22222222-2222-4222-8222-222222222222.jsonl'), jsonl({ type: 'summary', summary: 'only a summary' }));
  const mirror = mirrorRoot(ctx);
  write(join(mirror, PERSONAL, 'codex/sessions/2026/12/02/rollout-a.jsonl'), CODEX_SESSION);
  write(join(mirror, TEAM, 'claude/projects/-srv-api/33333333-3333-4333-8333-333333333333.jsonl'), jsonl(
    { type: 'user', cwd: '/srv/api', timestamp: '2026-12-03T08:00:00Z', message: { role: 'user', content: 'bob asks about the API' } },
  ));

  // A fake Obelisk behind the hook: it prints a search result, and records a full build.
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  const fake = join(bin, 'obelisk');
  writeFileSync(fake, `#!/bin/sh\nif [ "$1" = "--build" ]; then touch "${join(tmp, 'built')}"; exit 0; fi\n`
    + `printf '%s\\n' '[{"message":{"text":"a"},"session":{"id":"s-local"}},{"message":{"text":"b"},"session":{"id":"s-bob"}},{"message":{"text":"c"},"session":{"id":"s-desk"}}]'\n`);
  chmodSync(fake, 0o755);

  saveConfig(ctx, { ...loadConfig(ctx), hostName: 'laptop', user: { id: 'u1', name: 'alice' } });
  const state = loadState(ctx);
  state.pulls['space-personal'] = {
    cursor: 1, dir: 'personal', streams: {}, space: { kind: 'personal', name: 'personal' },
    hosts: { 'alice@desktop-aaaaaaaa': { userName: 'alice', hostName: 'desktop', hostId: 'aaaaaaaa-0000-4000-8000-000000000000' } },
  };
  saveState(ctx, state);

  // Obelisk's index, as far as the labels read it.
  const db = new DatabaseSync(join(tmp, '.obelisk', 'obelisk.sqlite'));
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, jsonl_path TEXT)');
  const insert = db.prepare('INSERT INTO sessions VALUES (?, ?)');
  insert.run('s-local', join(ctx.roots.claude, 'projects/-work-app/11111111-1111-4111-8111-111111111111.jsonl'));
  insert.run('s-bob', join(mirror, TEAM, 'claude/projects/-srv-api/33333333-3333-4333-8333-333333333333.jsonl'));
  insert.run('s-desk', join(mirror, PERSONAL, 'codex/sessions/2026/12/02/rollout-a.jsonl'));
  db.close();
});

after(() => rmSync(tmp, { recursive: true, force: true }));

const settingsRoots = () =>
  (JSON.parse(readFileSync(ctx.obeliskSettingsPath, 'utf8')) as { providerRoots: Record<string, string[]> }).providerRoots;

test('own machines are shown to AI by default, teammates are not', () => {
  const sources = listSources(ctx, loadConfig(ctx), loadState(ctx));
  assert.deepEqual(sources.map((s) => [s.id, s.ai, s.mine]), [['local', true, true], [PERSONAL, true, true], [TEAM, false, false]]);
  assert.equal(sources[2]!.userName, 'bob', 'a mirror without recorded names is read from its directory name');
  assert.equal(sources[2]!.space.name, 'core');

  assert.equal(registerMirrorRoots(ctx).changed, true);
  const roots = settingsRoots();
  assert.deepEqual(roots['codex'], [ctx.roots.codex, join(mirrorRoot(ctx), PERSONAL, 'codex')]);
  assert.equal(roots['claude'], undefined, 'a hidden source is not listed; Obelisk keeps its default root');
});

test('showing and hiding a source updates Obelisk, and hiding rebuilds its index', async () => {
  const fake = join(tmp, 'bin', 'obelisk');
  saveConfig(ctx, installShim(loadConfig(ctx), fake));
  assert.match(readFileSync(fake, 'utf8'), /hook-run/);

  setAiVisible(ctx, TEAM, true);
  assert.deepEqual(settingsRoots()['claude'], [ctx.roots.claude, join(mirrorRoot(ctx), TEAM, 'claude')]);
  assert.equal(existsSync(join(tmp, 'built')), false, 'showing needs no rebuild');

  const hidden = setAiVisible(ctx, TEAM, false);
  assert.equal(hidden.rebuilding, true);
  assert.deepEqual(settingsRoots()['claude'], [ctx.roots.claude]);
  for (let i = 0; i < 50 && !existsSync(join(tmp, 'built')); i++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(existsSync(join(tmp, 'built')), true, 'the real Obelisk behind the hook was asked for a full build');
  assert.throws(() => setAiVisible(ctx, 'local', false), /always readable/);
});

test('search hits from another machine or a teammate carry their origin', () => {
  setAiVisible(ctx, TEAM, true);
  const out = JSON.parse(annotateSearch(execFileSync(join(tmp, 'bin', 'obelisk.obelisk-cloud-original'), ['--search', 'x'], { encoding: 'utf8' }), ctx)) as
    { session: { id: string; origin?: string } }[];
  assert.equal(out[0]!.session.origin, undefined, 'this machine\'s own history is not labelled');
  assert.match(out[1]!.session.origin!, /teammate bob's machine "laptop" \(team core\)/);
  assert.match(out[2]!.session.origin!, /user's other machine "desktop"/);
  assert.equal(annotateSearch('not json', ctx), 'not json');
  assert.match(aiNotice(ctx)!, /teammate bob/);

  setAiVisible(ctx, TEAM, false);
  setAiVisible(ctx, PERSONAL, false);
  assert.equal(aiNotice(ctx), null, 'no notice while no other source is shown');
  setAiVisible(ctx, PERSONAL, true);
});

test('the installed hook labels search output end to end', () => {
  const fake = join(tmp, 'bin', 'obelisk');
  const env = {
    ...process.env, OBELISK_HOME: join(tmp, '.obelisk'), CLAUDE_CONFIG_DIR: ctx.roots.claude, CODEX_HOME: ctx.roots.codex,
  };
  const result = execFileSync('sh', ['-c', `"${fake}" --search x 2>"${join(tmp, 'stderr')}"`], { encoding: 'utf8', env });
  const hits = JSON.parse(result) as { session: { origin?: string } }[];
  assert.match(hits[2]!.session.origin!, /desktop/);
  assert.match(readFileSync(join(tmp, 'stderr'), 'utf8'), /\[obelisk-cloud\] Results can include history synced from other machines/);
  assert.doesNotMatch(readFileSync(join(tmp, 'stderr'), 'utf8'), /ExperimentalWarning/);

  // Reinstalling over an older hook script rewrites it.
  writeFileSync(fake, '#!/bin/sh\n# obelisk-cloud shim: old\nexec true\n');
  installShim(loadConfig(ctx), fake);
  assert.match(readFileSync(fake, 'utf8'), /hook-run/);
});

test('transcripts read as conversations', async () => {
  const cache = new Map();
  const sources = listSources(ctx, loadConfig(ctx), loadState(ctx));
  const sessions = await listSessions(sources, cache);
  assert.deepEqual(sessions.map((s) => [s.sourceId, s.provider, s.title, s.cwd]).sort(), [
    ['local', 'claude', 'Why does login fail?', '/work/app'],
    [PERSONAL, 'codex', 'Add a health check', '/srv/api'],
    [TEAM, 'claude', 'bob asks about the API', '/srv/api'],
  ], 'subagent files and summary-only files are not sessions of their own');

  const claude = await readSession('claude', join(ctx.roots.claude, 'projects/-work-app/11111111-1111-4111-8111-111111111111.jsonl'));
  assert.deepEqual(claude.map((m) => [m.role, m.parts.map((p) => p.type)]), [
    ['user', ['text']], ['assistant', ['reasoning', 'text', 'tool', 'text']], ['user', ['text']],
  ]);
  const tool = claude[1]!.parts[2]!;
  assert.equal(tool.type === 'tool' && tool.output, 'export const login = () => null;');

  const codex = await readSession('codex', join(mirrorRoot(ctx), PERSONAL, 'codex/sessions/2026/12/02/rollout-a.jsonl'));
  assert.deepEqual(codex.map((m) => [m.role, m.parts.map((p) => p.type)]), [['user', ['text']], ['assistant', ['reasoning', 'tool', 'text']]]);
  const call = codex[1]!.parts[1]!;
  assert.equal(call.type === 'tool' && call.output, 'server.ts');
});

function get(port: number, path: string, headers: Record<string, string> = {}, method = 'GET', body?: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((done, fail) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => done({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on('error', fail);
    req.end(body);
  });
}

test('the panel asks for its token and serves sessions', async () => {
  const web = join(tmp, 'web');
  write(join(web, 'index.html'), '<!doctype html><title>panel</title>');
  const panel = await startPanel(ctx, { host: '127.0.0.1', port: 0, token: 'secret-token', webDir: web });
  const port = Number(new URL(panel.url).port);
  try {
    assert.equal((await get(port, '/api/overview')).status, 401);
    assert.equal((await get(port, '/')).status, 401, 'the page itself needs the token');
    assert.equal((await get(port, '/?token=wrong')).status, 403);
    const signIn = await get(port, '/?token=secret-token');
    assert.equal(signIn.status, 303);
    const cookie = String((signIn.headers['set-cookie'] as string[])[0]).split(';')[0]!;
    assert.equal((await get(port, '/api/overview', { cookie, host: 'evil.example:80' })).status, 421, 'a rebinding host is refused');

    assert.equal((await get(port, '/', { cookie })).status, 200);
    const overview = JSON.parse((await get(port, '/api/overview', { cookie })).body) as { sources: { id: string; ai: boolean }[] };
    assert.deepEqual(overview.sources.map((s) => s.id), ['local', PERSONAL, TEAM]);

    const { sessions } = JSON.parse((await get(port, '/api/sessions', { cookie })).body) as { sessions: { key: string; sourceId: string }[] };
    const bob = sessions.find((s) => s.sourceId === TEAM)!;
    const page = JSON.parse((await get(port, `/api/session?key=${encodeURIComponent(bob.key)}`, { cookie })).body) as { total: number; messages: unknown[] };
    assert.equal(page.total, 1);
    const forged = `local|claude|../../../etc/passwd`;
    assert.equal((await get(port, `/api/session?key=${encodeURIComponent(forged)}`, { cookie })).status, 404, 'only listed files open');

    assert.equal((await get(port, '/api/ai', { cookie }, 'POST', JSON.stringify({ source: TEAM, visible: true }))).status, 403, 'a POST needs the header a form cannot send');
    const toggled = await get(port, '/api/ai', { cookie, 'x-obc': '1' }, 'POST', JSON.stringify({ source: TEAM, visible: true }));
    assert.equal(toggled.status, 200);
    assert.equal(listSources(ctx, loadConfig(ctx), loadState(ctx)).find((s) => s.id === TEAM)!.ai, true);
  } finally {
    await panel.close();
  }
});

test('listing many long transcripts leaves no file open', { skip: process.platform !== 'linux' && 'needs /proc' }, async () => {
  const dir = join(tmp, 'many');
  const head = JSON.stringify({ type: 'user', cwd: '/work/many', timestamp: '2026-12-01T00:00:00Z', message: { role: 'user', content: 'a long one' } });
  const filler = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(4000) }] } });
  const body = `${head}\n${`${filler}\n`.repeat(60)}`;
  for (let i = 0; i < 80; i++) write(join(dir, '.claude', 'projects', '-work-many', `${String(i).padStart(8, '0')}-1111-4111-8111-111111111111.jsonl`), body);
  const source = { ...listSources(ctx, loadConfig(ctx), loadState(ctx))[0]!, id: 'many', roots: { claude: join(dir, '.claude') } };
  const { readdirSync } = await import('node:fs');
  const open = () => readdirSync('/proc/self/fd').length;
  const before = open();
  const sessions = await listSessions([source], new Map());
  assert.equal(sessions.length, 80);
  await new Promise((done) => setTimeout(done, 50));
  assert.ok(open() - before < 5, `descriptors grew from ${before} to ${open()}`);
});

test('the panel reads compressed Codex transcripts, prefers a plain copy, and survives a cut-off frame', async () => {
  const { zstdCompressSync } = await import('node:zlib');
  const root = join(tmp, 'zst', '.codex');
  const text = CODEX_SESSION;
  write(join(root, 'archived_sessions/rollout-z1.jsonl.zst'), '');
  writeFileSync(join(root, 'archived_sessions/rollout-z1.jsonl.zst'), zstdCompressSync(Buffer.from(text)));
  // Both forms of one session: only the plain one is listed.
  write(join(root, 'sessions/2026/12/02/rollout-z2.jsonl'), text);
  writeFileSync(join(root, 'sessions/2026/12/02/rollout-z2.jsonl.zst'), zstdCompressSync(Buffer.from(text)));
  // A file whose last frame is still being written.
  const whole = zstdCompressSync(Buffer.from(text));
  writeFileSync(join(root, 'archived_sessions/rollout-z3.jsonl.zst'), whole.subarray(0, Math.floor(whole.byteLength / 2)));

  const source = { ...listSources(ctx, loadConfig(ctx), loadState(ctx))[0]!, id: 'zst', roots: { codex: root } };
  const sessions = await listSessions([source], new Map());
  assert.deepEqual(sessions.map((s) => s.path).sort(), ['archived_sessions/rollout-z1.jsonl.zst', 'sessions/2026/12/02/rollout-z2.jsonl']);
  assert.ok(sessions.every((s) => s.title === 'Add a health check'));

  const messages = await readSession('codex', join(root, 'archived_sessions/rollout-z1.jsonl.zst'));
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  const partial = await readSession('codex', join(root, 'archived_sessions/rollout-z3.jsonl.zst'));
  assert.ok(Array.isArray(partial), 'a cut-off file reads as far as it goes instead of hanging');
  // An archive with no title in reach is listed after reading only its head, not inflated whole.
  const noise = JSON.stringify({ type: 'response_item', payload: { type: 'reasoning', summary: [] }, pad: 'y'.repeat(100_000) }) + '\n';
  writeFileSync(join(root, 'archived_sessions/rollout-z4.jsonl.zst'), zstdCompressSync(Buffer.from(noise.repeat(600))));
  const started = performance.now();
  await listSessions([source], new Map());
  assert.ok(performance.now() - started < 2000, 'listing stops after the probe limit');
  await assert.rejects(readSession('codex', join(root, 'archived_sessions/removed.jsonl.zst')), /ENOENT/, 'a file removed after listing is an error for that request, not a crash');
});
