import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import type { Config, Context, State } from '../src/client/context.ts';
import { distillForComitree, pushDistilledBundle, sanitizeText, writeDistilledOutput } from '../src/client/distill.ts';

function makeEnv(): { root: string; ctx: Context; config: Config; state: State; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'obc-distill-'));
  const ctx: Context = {
    cloudHome: join(root, 'cloud'),
    roots: { claude: join(root, 'local-claude'), codex: join(root, 'local-codex') },
    obeliskSettingsPath: join(root, 'settings.json'),
  };
  const config: Config = {
    hostId: 'host-1',
    hostName: 'dev-box',
    user: { id: 'u1', name: 'alice' },
    shares: [],
    excludes: [],
  };
  const state: State = {
    uploads: {},
    projects: {},
    pulls: {
      'space-team-1': {
        cursor: 10,
        dir: 'team-core-11223344',
        streams: {},
        space: { kind: 'team', name: 'core' },
        hosts: {
          'bob@mac-aabbccdd': { userName: 'bob', hostName: 'mac', hostId: 'h2' },
        },
      },
    },
  };
  return { root, ctx, config, state, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function writeClaudeSession(rootDir: string, projectSlug: string, fileName: string, records: Record<string, unknown>[]): string {
  const dir = join(rootDir, 'projects', projectSlug);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, fileName);
  writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  return file;
}

test('sanitizeText scrubs home paths and obvious secret tokens', () => {
  const raw = 'Checked /Users/alice/projects/airi/.env with sk-1234567890abcdefghijklmnop and ghp_1234567890abcdefghij and Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9';
  const clean = sanitizeText(raw);
  assert.ok(!clean.includes('/Users/alice'));
  assert.ok(clean.includes('~/projects/airi/.env'));
  assert.ok(!clean.includes('sk-1234567890'));
  assert.ok(!clean.includes('ghp_1234567890'));
  assert.ok(!clean.includes('eyJhbGci'));
});

test('distillForComitree enforces team-only boundary, folds tools, tracks incremental cursor, and pushes HTTP', async () => {
  const env = makeEnv();
  try {
    // 1. Write a personal/local session that MUST NOT be emitted by default
    writeClaudeSession(env.ctx.roots.claude, '-Users-alice-projects-secret', 'personal.jsonl', [
      { type: 'user', cwd: '/Users/alice/projects/secret', timestamp: '2026-12-13T09:00:00Z', message: { content: 'Personal secret diary' } },
      {
        type: 'assistant',
        timestamp: '2026-12-13T09:01:00Z',
        message: { content: [{ type: 'text', text: '结论：这是个人空间里的私密会话，默认绝不能推送到团队发现流。' }] },
      },
    ]);

    // 2. Write a decrypted team-space mirror session with tool calls + pending decision + secret token
    const teamClaudeRoot = join(env.ctx.cloudHome, 'mirror', 'team-core-11223344', 'bob@mac-aabbccdd', 'claude');
    const teamFile = writeClaudeSession(teamClaudeRoot, '-Users-bob-git-moeru-ai-airi', 's1.jsonl', [
      { type: 'user', cwd: '/Users/bob/git/moeru-ai/airi', timestamp: '2026-12-13T10:00:00Z', message: { content: '排查 AIRI 桌面端后台渲染负载过高问题' } },
      {
        type: 'assistant',
        timestamp: '2026-12-13T10:02:00Z',
        message: {
          content: [
            { type: 'thinking', thinking: 'internal chain of thought' },
            { type: 'tool_use', id: 't1', name: 'Bash', input: { cmd: 'ps aux' } },
            { type: 'tool_use', id: 't2', name: 'Read', input: { path: '/Users/bob/git/moeru-ai/airi/src/render.ts' } },
            {
              type: 'text',
              text: '**结论先行**：根因在每帧提交透明窗口，已在 moeru-ai/airi#3796 补齐分频测试，日志路径 /Users/bob/git/moeru-ai/airi/out.log，测试 key sk-9999999999abcdefghijkl。\n\n待确认：\n1. 是否把 120Hz 屏默认帧率上限改为 60？等你拍板。',
            },
          ],
        },
      },
    ]);

    // First incremental run: only team session emitted, personal excluded
    const run1 = await distillForComitree(env.ctx, env.config, env.state);
    assert.equal(run1.scannedSources, 1);
    assert.equal(run1.emitted, 1);
    const ev = run1.bundle.events[0]!;
    assert.equal(ev.obeliskRef.spaceName, 'core');
    assert.equal(ev.agent, 'Claude Code');
    assert.equal(ev.project, 'moeru-ai/airi');
    assert.equal(ev.kind, 'decision');
    assert.equal(ev.toolCallsFolded, 2);
    assert.ok(ev.prs.includes('moeru-ai/airi#3796'));
    assert.ok(ev.pendingAsk?.includes('120Hz'));
    assert.ok(!ev.body.includes('/Users/bob'));
    assert.ok(!ev.body.includes('sk-9999999999'));

    // Second incremental run with no file changes: skipped cleanly
    const run2 = await distillForComitree(env.ctx, env.config, env.state);
    assert.equal(run2.emitted, 0);
    assert.equal(run2.skippedUnchanged, 1);

    // Append a new user approval + substantive assistant turn -> picked up incrementally
    appendFileSync(
      teamFile,
      [
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-13T10:12:00Z',
          message: { content: '同意，默认上限改成 60 后直接合 PR 吧' },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-13T10:15:00Z',
          message: {
            content: [
              { type: 'text', text: '已完成 Mac 复测并合并 moeru-ai/airi#3796，全部通过，120Hz 功耗从 68% 降到 42%。' },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    const run3 = await distillForComitree(env.ctx, env.config, env.state);
    assert.equal(run3.emitted, 1);
    assert.equal(run3.bundle.events[0]!.kind, 'shipped');

    // Verify JS snapshot export format for Comitree
    const outJs = join(env.root, 'obelisk-feed.js');
    writeDistilledOutput(outJs, run3.bundle);
    const jsText = readFileSync(outJs, 'utf8');
    assert.ok(jsText.startsWith('window.OBELISK_FEED = '));
    assert.ok(jsText.includes('moeru-ai/airi#3796'));

    // Verify real HTTP push to a local ingest server
    const received: { auth?: string; body: unknown }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c as Buffer));
      req.on('end', () => {
        received.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ accepted: 1 }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    try {
      const pushed = await pushDistilledBundle(`http://127.0.0.1:${addr.port}/api/obelisk/events`, run3.bundle, 'test-secret');
      assert.equal(pushed.status, 200);
      assert.equal(pushed.accepted, 1);
      assert.equal(received.length, 1);
      assert.equal(received[0]!.auth, 'Bearer test-secret');
    } finally {
      server.close();
    }

    // Opt-in includePersonal picks up both personal + team
    const runAll = await distillForComitree(env.ctx, env.config, env.state, { includePersonal: true, reset: true, dryRun: true });
    assert.equal(runAll.emitted, 2);
  } finally {
    env.cleanup();
  }
});
