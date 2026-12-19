import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import type { Context } from '../src/client/context.ts';
import { loadConfig, mirrorRoot, saveConfig } from '../src/client/context.ts';
import { readTranscript } from '../src/client/transcripts.ts';
import type { UtreeSession } from '../src/client/utree.ts';
import { loadUtreeState, pushIndex, repositoryName } from '../src/client/utree.ts';

let tmp: string;
let ctx: Context;

const jsonl = (...records: unknown[]) => records.map((r) => JSON.stringify(r)).join('\n') + '\n';

function write(path: string, content: string, at: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  utimesSync(path, new Date(at), new Date(at));
}

const claude = (cwd: string, id: string, first: string) => jsonl(
  { type: 'user', sessionId: id, cwd, gitBranch: 'main', timestamp: '2026-12-10T10:00:00Z', message: { role: 'user', content: first } },
  { type: 'assistant', sessionId: id, cwd, gitBranch: 'feat/login', timestamp: '2026-12-10T10:00:02Z', message: {
    id: 'msg_1', role: 'assistant', model: 'claude-test-1', usage: { output_tokens: 40 },
    content: [{ type: 'thinking', thinking: 'A private thought.' }],
  } },
  { type: 'assistant', sessionId: id, cwd, gitBranch: 'feat/login', timestamp: '2026-12-10T10:00:03Z', message: {
    id: 'msg_1', role: 'assistant', model: 'claude-test-1', usage: { output_tokens: 40 },
    content: [{ type: 'text', text: 'Let me read the file.' }, { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: `${cwd}/auth.ts`, limit: 20 } }],
  } },
  { type: 'user', sessionId: id, cwd, gitBranch: 'feat/login', timestamp: '2026-12-10T10:00:04Z', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_1', content: 'export const secret = "do-not-send";' },
  ] } },
  { type: 'assistant', sessionId: id, cwd, gitBranch: 'feat/login', timestamp: '2026-12-10T10:00:05Z', message: {
    id: 'msg_2', role: 'assistant', model: 'claude-test-1', usage: { output_tokens: 15 },
    content: [{ type: 'text', text: 'It returns null.' }],
  } },
  { type: 'assistant', sessionId: id, cwd, gitBranch: 'feat/login', timestamp: '2026-12-10T10:00:05Z', isMeta: true, message: {
    id: 'msg_3', role: 'assistant', model: 'harness-notice', usage: { output_tokens: 0 }, content: [],
  } },
);

const CODEX = jsonl(
  { timestamp: '2026-12-11T09:00:00Z', type: 'session_meta', payload: {
    id: 'codex-1', cwd: '/srv/api', timestamp: '2026-12-11T09:00:00Z', git: { branch: 'release', repository_url: 'https://git.example.com/acme/api.git' },
  } },
  { timestamp: '2026-12-11T09:00:01Z', type: 'turn_context', payload: { model: 'codex-test-1', cwd: '/srv/api' } },
  { timestamp: '2026-12-11T09:00:02Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Add a health check' }] } },
  { timestamp: '2026-12-11T09:00:04Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}', call_id: 'call_1' } },
  { timestamp: '2026-12-11T09:00:06Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Added /health.' }] } },
  { timestamp: '2026-12-11T09:00:07Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { output_tokens: 90 } } } },
  { timestamp: '2026-12-11T09:00:08Z', type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { output_tokens: 120 } } } },
);

const APP = 'projects/-work-app/11111111-1111-4111-8111-111111111111.jsonl';

/** A utree that records what it was sent, and can be told to fail. */
function utree() {
  const requests: { url: string; token: string | null; sessions: UtreeSession[] }[] = [];
  let failing = false;
  const fetchImpl = (async (url: URL | string, init?: RequestInit) => {
    if (failing) return new Response(JSON.stringify({ error: 'the workspace is asleep' }), { status: 503 });
    const body = JSON.parse(String(init?.body)) as { sessions: UtreeSession[] };
    requests.push({ url: String(url), token: new Headers(init?.headers).get('authorization'), sessions: body.sessions });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
  return { requests, fetchImpl, fail: (value: boolean) => { failing = value; } };
}

const origin = async (cwd: string) => cwd === '/work/app' ? 'git@git.example.com:acme/app.git' : null;

before(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'obc-utree-')));
  ctx = {
    cloudHome: join(tmp, '.obelisk', 'cloud'),
    roots: { claude: join(tmp, '.claude'), codex: join(tmp, '.codex') },
    obeliskSettingsPath: join(tmp, '.obelisk', 'settings.json'),
  };
  write(join(ctx.roots.claude, APP), claude('/work/app', 'session-app', 'Why does login fail?'), '2026-12-10T10:00:05Z');
  write(join(ctx.roots.claude, 'projects/-work-shared/22222222-2222-4222-8222-222222222222.jsonl'), claude('/work/shared/web', 'session-shared', 'Ship the page'), '2026-12-10T11:00:00Z');
  write(join(ctx.roots.claude, 'projects/-work-secret/33333333-3333-4333-8333-333333333333.jsonl'), claude('/work/secret', 'session-secret', 'Rotate the keys'), '2026-12-10T12:00:00Z');
  write(join(ctx.roots.claude, 'projects/-work-old/44444444-4444-4444-8444-444444444444.jsonl'), claude('/work/old', 'session-old', 'An old question'), '2026-11-01T00:00:00Z');
  write(join(ctx.roots.codex, 'sessions/2026/12/11/rollout-a.jsonl'), CODEX, '2026-12-11T09:00:08Z');
  // Another machine's history in the mirror: that machine sends its own.
  write(join(mirrorRoot(ctx), 'personal/alice@desktop-aaaaaaaa/claude/projects/-home-x/55555555-5555-4555-8555-555555555555.jsonl'), claude('/home/x', 'session-desktop', 'From the desktop'), '2026-12-12T00:00:00Z');
  saveConfig(ctx, {
    ...loadConfig(ctx), hostName: 'laptop', user: { id: 'u1', name: 'alice' }, personalSpaceId: 'space-personal',
    shares: [{ project: '/work/shared', spaceId: 'space-team' }], excludes: ['/work/secret'],
    utree: { endpoint: 'https://utree.example.com', token: 'utree_test', since: '2026-12-01T00:00:00.000Z' },
  });
});

after(() => rmSync(tmp, { recursive: true, force: true }));

test('a transcript gives its session, branch, model and output tokens', async () => {
  const claudeRead = await readTranscript('claude', join(ctx.roots.claude, APP));
  assert.deepEqual(claudeRead.meta, {
    sessionId: 'session-app', cwd: '/work/app', branch: 'feat/login', repositoryUrl: null, model: 'claude-test-1',
    outputTokens: 55, startedAt: '2026-12-10T10:00:00Z', endedAt: '2026-12-10T10:00:05Z',
  }, 'the branch is the last one recorded; a response written as two records counts once');
  const codexRead = await readTranscript('codex', join(ctx.roots.codex, 'sessions/2026/12/11/rollout-a.jsonl'));
  assert.deepEqual(codexRead.meta, {
    sessionId: 'codex-1', cwd: '/srv/api', branch: 'release', repositoryUrl: 'https://git.example.com/acme/api.git', model: 'codex-test-1',
    outputTokens: 120, startedAt: '2026-12-11T09:00:00Z', endedAt: '2026-12-11T09:00:06Z',
  });
});

test('a repository is named owner/name whatever form its remote has', () => {
  assert.equal(repositoryName('https://git.example.com/acme/api.git'), 'acme/api');
  assert.equal(repositoryName('git@git.example.com:acme/app.git'), 'acme/app');
  assert.equal(repositoryName('ssh://git@git.example.com:2222/group/acme/app'), 'acme/app');
  assert.equal(repositoryName('/srv/git/app.git'), null, 'a local path names no owner');
});

test('the first run sends this machine\'s sessions since the start date, private unless shared', async () => {
  const server = utree();
  const result = await pushIndex(ctx, { fetch: server.fetchImpl, origin });
  assert.deepEqual(result, { sent: 3, waiting: 0 });
  assert.equal(server.requests.length, 1);
  assert.equal(server.requests[0]!.url, 'https://utree.example.com/api/actions/obelisk.push');
  assert.equal(server.requests[0]!.token, 'Bearer utree_test');

  const sent = new Map(server.requests[0]!.sessions.map((session) => [session.sessionId, session]));
  assert.deepEqual([...sent.keys()].sort(), ['codex-1', 'session-app', 'session-shared'],
    'not the excluded project, not the session from before the start date, not another machine\'s mirror');

  const app = sent.get('session-app')!;
  assert.deepEqual(
    { ...app, messages: undefined, recent: undefined },
    {
      sessionId: 'session-app', title: 'Why does login fail?', agent: 'Claude Code', model: 'claude-test-1', machine: 'laptop',
      space: 'personal', repo: 'acme/app', branch: 'feat/login', visibility: 'private',
      startedAt: '2026-12-10T10:00:00Z', lastActivityAt: '2026-12-10T10:00:05Z',
      messagesCount: 4, turns: 1, outTokens: 55, tools: [['Read', 1]], messages: undefined, recent: undefined,
    },
  );
  assert.deepEqual(app.messages.map((m) => [m.role, m.text, m.tool]), [
    ['user', 'Why does login fail?', undefined],
    ['assistant', 'Let me read the file.', undefined],
    ['tool', '/work/app/auth.ts', 'Read'],
    ['assistant', 'It returns null.', undefined],
  ], 'what the person and the agent said, and a line per tool call');
  assert.equal(new Set(app.messages.map((m) => m.id)).size, 4, 'every entry has its own id');
  assert.deepEqual(app.recent, [{ name: 'Read', what: '/work/app/auth.ts', at: '2026-12-10T10:00:03Z' }]);
  const everything = JSON.stringify(server.requests);
  assert.equal(everything.includes('do-not-send'), false, 'tool output stays on the machine');
  assert.equal(everything.includes('A private thought'), false, 'reasoning stays on the machine');
  assert.equal(everything.includes('Rotate the keys'), false, 'an excluded project is never sent');

  assert.equal(sent.get('session-shared')!.visibility, 'team', 'a project shared with a team is the team\'s to see');
  assert.equal(sent.get('session-shared')!.repo, null, 'a directory without a remote names no repository');
  const codex = sent.get('codex-1')!;
  assert.deepEqual([codex.agent, codex.repo, codex.branch, codex.model, codex.outTokens, codex.visibility],
    ['Codex', 'acme/api', 'release', 'codex-test-1', 120, 'private']);
});

test('a second run sends nothing, and a session that grew is sent again', async () => {
  const server = utree();
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 0, waiting: 0 });
  assert.equal(server.requests.length, 0);

  const file = join(ctx.roots.claude, APP);
  appendFileSync(file, jsonl({ type: 'user', sessionId: 'session-app', cwd: '/work/app', gitBranch: 'feat/login', timestamp: '2026-12-12T08:00:00Z', message: { role: 'user', content: 'Thanks' } }));
  utimesSync(file, new Date('2026-12-12T08:00:00Z'), new Date('2026-12-12T08:00:00Z'));
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 1, waiting: 0 });
  assert.deepEqual(server.requests[0]!.sessions.map((s) => [s.sessionId, s.lastActivityAt, s.turns]), [['session-app', '2026-12-12T08:00:00Z', 2]]);
});

test('a refused send is remembered and tried again', async () => {
  const server = utree();
  const file = join(ctx.roots.claude, APP);
  appendFileSync(file, jsonl({ type: 'user', sessionId: 'session-app', cwd: '/work/app', timestamp: '2026-12-12T09:00:00Z', message: { role: 'user', content: 'One more thing' } }));
  utimesSync(file, new Date('2026-12-12T09:00:00Z'), new Date('2026-12-12T09:00:00Z'));

  server.fail(true);
  await assert.rejects(pushIndex(ctx, { fetch: server.fetchImpl, origin }), /utree refused the session index \(503\): the workspace is asleep/);
  assert.match(loadUtreeState(ctx).lastError ?? '', /503/);

  server.fail(false);
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 1, waiting: 0 });
  assert.equal(loadUtreeState(ctx).lastError, undefined);
});

test('a new share, a new exclusion or another target sends unchanged sessions again', async () => {
  const server = utree();
  const before = loadConfig(ctx);
  saveConfig(ctx, { ...before, shares: [...before.shares, { project: '/work/app', spaceId: 'space-team' }] });
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 1, waiting: 0 });
  assert.deepEqual(server.requests[0]!.sessions.map((s) => [s.sessionId, s.visibility]), [['session-app', 'team']], 'the share reaches a session that did not change');

  saveConfig(ctx, { ...before, excludes: [...before.excludes, '/work/app'] });
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 0, waiting: 0 }, 'an exclusion sends nothing');
  saveConfig(ctx, before);
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 1, waiting: 0 });
  assert.deepEqual(server.requests[1]!.sessions.map((s) => [s.sessionId, s.visibility]), [['session-app', 'private']], 'lifting the exclusion sends it again');

  saveConfig(ctx, { ...before, utree: { ...before.utree!, token: 'utree_other_member' } });
  const other = await pushIndex(ctx, { fetch: server.fetchImpl, origin });
  assert.deepEqual(other, { sent: 3, waiting: 0 }, 'another member\'s token has received nothing yet');
  assert.equal(server.requests[2]!.token, 'Bearer utree_other_member');
  assert.equal(JSON.stringify(server.requests[2]).includes('Rotate the keys'), false);
  saveConfig(ctx, before);
  await pushIndex(ctx, { fetch: server.fetchImpl, origin });
});

test('a run out of time leaves the rest for the next run', async () => {
  const server = utree();
  for (const name of ['a', 'b', 'c']) {
    write(join(ctx.roots.claude, `projects/-work-more/${name}.jsonl`), claude('/work/more', `session-${name}`, `Question ${name}`), `2026-12-13T0${name.charCodeAt(0) - 96}:00:00Z`);
  }
  const first = await pushIndex(ctx, { fetch: server.fetchImpl, origin, budgetMs: -1 });
  assert.deepEqual(first, { sent: 0, waiting: 3 });
  assert.deepEqual(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), { sent: 3, waiting: 0 });
  assert.deepEqual(server.requests[0]!.sessions.map((s) => s.sessionId), ['session-c', 'session-b', 'session-a'], 'newest first');
});

test('a session with no typed person message is sent with an empty title, not a fixed sentence', async () => {
  const server = utree();
  write(join(ctx.roots.claude, 'projects/-work-app/66666666-6666-4666-8666-666666666666.jsonl'),
    claude('/work/app', 'session-wrapped', '<channel_request>Ship the page</channel_request>'), '2026-12-13T00:00:00Z');
  await pushIndex(ctx, { fetch: server.fetchImpl, origin });
  const wrapped = server.requests.flatMap((r) => r.sessions).find((s) => s.sessionId === 'session-wrapped');
  assert.equal(wrapped?.title, '', 'utree shows the session note title, or says there is none');
});

test('without a utree workspace nothing is read or sent', async () => {
  const { utree: _target, ...rest } = loadConfig(ctx);
  saveConfig(ctx, rest);
  const server = utree();
  assert.equal(await pushIndex(ctx, { fetch: server.fetchImpl, origin }), null);
  assert.equal(server.requests.length, 0);
});
