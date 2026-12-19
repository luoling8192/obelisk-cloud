import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

import type { ProviderId } from '../protocol/types.ts';
import type { Config, Context } from './context.ts';
import { loadConfig, loadState, readJsonFile, writeJsonFile } from './context.ts';
import { tryLock } from './lock.ts';
import { isInside } from './scan.ts';
import { listSources } from './sources.ts';
import type { Message, SessionSummary, TranscriptMeta } from './transcripts.ts';
import { listSessions, readTranscript } from './transcripts.ts';

/**
 * Sends the index of this machine's sessions to a utree workspace: where each
 * session ran, when, how much it used, and the tail of what the person and the
 * agent said. utree cannot read Obelisk Cloud, which holds ciphertext only, so
 * a machine that holds the transcripts sends the index itself.
 *
 * A machine sends the sessions recorded on it, never a mirror: every machine
 * of every member sends its own, under its owner's utree token, and utree
 * shows a private session to that owner alone.
 */

/** Where the index goes. `since` is the earliest activity that is sent; older sessions stay out. */
export interface UtreeTarget { endpoint: string; token: string; since: string }

/** How a session leaves the machine: for its owner alone, for the team its project is shared with, or not at all. */
export type Disposition = 'private' | 'team' | 'excluded';

export interface UtreeState {
  /** The workspace and member the entries below were sent to. Another target starts from nothing. */
  target?: string;
  /** Session file -> the size and time it had when its index was last accepted, and how it was sent. */
  sent: Record<string, { size: number; mtimeMs: number; as: Disposition }>;
  lastSentAt?: string;
  lastError?: string;
}

export interface IndexResult {
  /** Sessions utree accepted in this run. */
  sent: number;
  /** Sessions that changed and wait for the next run, because this run used its time. */
  waiting: number;
}

/** One session as utree's `obelisk.push` action reads it. */
export interface UtreeSession {
  sessionId: string;
  title: string;
  agent: string;
  model: string | null;
  machine: string;
  space: string;
  repo: string | null;
  branch: string | null;
  visibility: 'private' | 'team';
  startedAt: string;
  lastActivityAt: string;
  messagesCount: number;
  turns: number;
  outTokens: number;
  tools: [string, number][];
  recent: { name: string; what: string; at: string }[];
  messages: { id: string; role: 'user' | 'assistant' | 'tool'; text: string; at: string; tool?: string; err?: boolean }[];
}

const AGENT_NAME: Record<ProviderId, string> = { claude: 'Claude Code', codex: 'Codex' };

/** utree keeps this many entries of a session's tail; a longer tail would be cut there. */
const TAIL_ENTRIES = 80;
/** The longest excerpt a utree workspace can be set to keep. */
const TEXT_CHARS = 8000;
const WHAT_CHARS = 160;
const RECENT_TOOLS = 12;
const BATCH_SESSIONS = 10;
const BATCH_BYTES = 1024 * 1024;
/** One run stops starting new requests after this long, so a first run over a long history does not hold up the sync loop. */
const RUN_BUDGET_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;

const clip = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max - 1)}…`;
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();

const statePath = (ctx: Context) => join(ctx.cloudHome, 'utree.json');

export function loadUtreeState(ctx: Context): UtreeState {
  const saved = readJsonFile<Partial<UtreeState>>(statePath(ctx)) ?? {};
  return { ...saved, sent: saved.sent ?? {} };
}

/** Names a target without keeping its token a second time. */
const targetId = (target: UtreeTarget) => createHash('sha256').update(`${target.endpoint}\n${target.token}`).digest('hex').slice(0, 16);

/** An excluded project wins over a share, as it does for the sync itself. */
function dispositionOf(project: string | null, config: Config): Disposition {
  if (project === null) return 'private';
  if (config.excludes.some((dir) => isInside(project, dir))) return 'excluded';
  return config.shares.some((share) => share.spaceId !== config.personalSpaceId && isInside(project, share.project)) ? 'team' : 'private';
}

/** What a tool was asked to do, in one line: its first text argument, or the arguments as they are. */
function toolWhat(input: string): string {
  let parsed: unknown;
  try { parsed = JSON.parse(input); } catch { return clip(oneLine(input), WHAT_CHARS); }
  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const first = Object.values(parsed).find((value) => typeof value === 'string' && value.trim());
    if (typeof first === 'string') return clip(oneLine(first), WHAT_CHARS);
  }
  return clip(oneLine(input), WHAT_CHARS);
}

/**
 * `owner/name` of a repository from its remote, for an https, ssh or scp-like
 * address. utree names repositories this way.
 */
export function repositoryName(remote: string): string | null {
  const trimmed = remote.trim().replace(/\.git$/, '');
  let path: string | null = null;
  try { path = new URL(trimmed).pathname; } catch {
    // `git@host:owner/name` is not a URL; the path follows the first colon.
    const colon = trimmed.indexOf(':');
    if (colon > 0 && !trimmed.slice(0, colon).includes('/')) path = trimmed.slice(colon + 1);
  }
  const parts = (path ?? '').split('/').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('/') : null;
}

const run = promisify(execFile);

/** The `origin` remote of a working directory on this machine, or null when it is gone or is not a repository. */
async function originOf(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await run('git', ['-C', cwd, 'config', '--get', 'remote.origin.url'], { timeout: 5000 });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

/**
 * The index entry of one session. Reasoning and tool output stay on the
 * machine: the entry holds what the person and the agent said, and one line
 * per tool call.
 */
export function sessionEntry(
  summary: SessionSummary, transcript: { messages: Message[]; meta: TranscriptMeta },
  where: { machine: string; space: string; visibility: 'private' | 'team'; repo: string | null },
): UtreeSession {
  const { messages, meta } = transcript;
  const startedAt = meta.startedAt ?? summary.startedAt ?? summary.updatedAt;
  const entries: UtreeSession['messages'] = [];
  const toolCounts = new Map<string, number>();
  const recent: UtreeSession['recent'] = [];
  let at = startedAt;
  for (const message of messages) {
    at = message.at ?? at;
    message.parts.forEach((part, index) => {
      // An agent message grows while it runs, so every part is numbered from the start and keeps its id.
      const id = `${message.id}.${index}`;
      if (part.type === 'reasoning') return;
      at = part.at ?? at;
      if (part.type === 'text') entries.push({ id, role: message.role, text: clip(part.text, TEXT_CHARS), at });
      else {
        const what = toolWhat(part.input);
        toolCounts.set(part.name, (toolCounts.get(part.name) ?? 0) + 1);
        recent.push({ name: part.name, what, at });
        entries.push({ id, role: 'tool', tool: part.name, text: what, at, ...(part.isError ? { err: true } : {}) });
      }
    });
  }
  return {
    sessionId: meta.sessionId ?? basename(summary.path).replace(/\.jsonl(\.zst)?$/, ''),
    // An empty title lets utree show the session note's title, or say there is none, instead of a fixed sentence.
    title: summary.title ?? '',
    agent: AGENT_NAME[summary.provider],
    model: meta.model,
    machine: where.machine,
    space: where.space,
    repo: where.repo,
    branch: meta.branch,
    visibility: where.visibility,
    startedAt,
    lastActivityAt: meta.endedAt ?? summary.updatedAt,
    messagesCount: entries.length,
    turns: messages.filter((message) => message.role === 'user').length,
    outTokens: meta.outputTokens,
    tools: [...toolCounts.entries()].sort((a, b) => b[1] - a[1]),
    recent: recent.slice(-RECENT_TOOLS).reverse(),
    messages: entries.slice(-TAIL_ENTRIES),
  };
}

async function send(target: UtreeTarget, sessions: UtreeSession[], fetchImpl: typeof fetch): Promise<void> {
  const url = new URL('/api/actions/obelisk.push', target.endpoint);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${target.token}` },
      body: JSON.stringify({ sessions }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`cannot reach ${url.origin}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) {
    const text = await response.text();
    let message = text.slice(0, 200);
    try { message = (JSON.parse(text) as { error?: string }).error ?? message; } catch { /* not JSON */ }
    throw new Error(`utree refused the session index (${response.status}): ${message}`);
  }
}

const probeCache = new Map<string, { size: number; mtimeMs: number; summary: SessionSummary | null }>();

/**
 * Sends the index of every local session that changed since it was last sent,
 * newest first. A session in an excluded project never leaves the machine. A
 * session is private unless its project is shared with a team. A session also
 * counts as changed when a share or an exclusion now gives it another
 * disposition, or when the target is another workspace or member.
 */
export async function pushIndex(
  ctx: Context, options: { fetch?: typeof fetch; origin?: (cwd: string) => Promise<string | null>; budgetMs?: number } = {},
): Promise<IndexResult | null> {
  const config = loadConfig(ctx);
  const target = config.utree;
  if (!target) return null;
  const release = tryLock(join(ctx.cloudHome, 'utree.lock'));
  if (!release) return { sent: 0, waiting: 0 };
  let state = loadUtreeState(ctx);
  if (state.target !== targetId(target)) state = { target: targetId(target), sent: {} };
  try {
    const fetchImpl = options.fetch ?? fetch;
    const origin = options.origin ?? originOf;
    const deadline = Date.now() + (options.budgetMs ?? RUN_BUDGET_MS);
    const local = listSources(ctx, config, loadState(ctx)).filter((source) => source.kind === 'local');
    const pending: { session: SessionSummary; as: Exclude<Disposition, 'excluded'> }[] = [];
    for (const session of await listSessions(local, probeCache)) {
      if (session.updatedAt < target.since) continue;
      const as = dispositionOf(session.cwd, config);
      const sent = state.sent[session.key];
      if (sent && sent.as === as && sent.size === session.size && sent.mtimeMs === Date.parse(session.updatedAt)) continue;
      // An excluded session is not read at all. One that was sent before the exclusion stays in utree.
      if (as === 'excluded') state.sent[session.key] = { size: session.size, mtimeMs: Date.parse(session.updatedAt), as };
      else pending.push({ session, as });
    }
    const origins = new Map<string, string | null>();
    let batch: { session: SessionSummary; as: Disposition; entry: UtreeSession }[] = [];
    let bytes = 0;
    let sent = 0;
    const flush = async () => {
      if (batch.length === 0) return;
      await send(target, batch.map((item) => item.entry), fetchImpl);
      for (const { session, as } of batch) state.sent[session.key] = { size: session.size, mtimeMs: Date.parse(session.updatedAt), as };
      state.lastSentAt = new Date().toISOString();
      delete state.lastError;
      writeJsonFile(statePath(ctx), state);
      sent += batch.length;
      batch = [];
      bytes = 0;
    };
    let handled = 0;
    for (const { session, as } of pending) {
      if (Date.now() > deadline) break;
      handled++;
      const transcript = await readTranscript(session.provider, join(ctx.roots[session.provider], session.path));
      const project = session.cwd;
      let remote = transcript.meta.repositoryUrl;
      if (remote === null && project) {
        if (!origins.has(project)) origins.set(project, await origin(project));
        remote = origins.get(project) ?? null;
      }
      const entry = sessionEntry(session, transcript, {
        machine: config.hostName,
        space: as === 'team' ? 'team' : 'personal',
        visibility: as,
        repo: remote ? repositoryName(remote) : null,
      });
      const size = Buffer.byteLength(JSON.stringify(entry));
      if (batch.length > 0 && (batch.length >= BATCH_SESSIONS || bytes + size > BATCH_BYTES)) await flush();
      batch.push({ session, as, entry });
      bytes += size;
    }
    await flush();
    writeJsonFile(statePath(ctx), state);
    return { sent, waiting: pending.length - handled };
  } catch (error) {
    state.lastError = error instanceof Error ? error.message : String(error);
    writeJsonFile(statePath(ctx), state);
    throw error;
  } finally {
    release();
  }
}

/** Checks the token against the workspace before it is saved, so a typo shows at once and not in a log. */
export async function checkTarget(target: Pick<UtreeTarget, 'endpoint' | 'token'>, fetchImpl: typeof fetch = fetch): Promise<void> {
  // The list of actions is the one read every signed-in caller may make.
  const url = new URL('/api/actions', target.endpoint);
  let response: Response;
  try {
    response = await fetchImpl(url, { headers: { authorization: `Bearer ${target.token}` }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (error) {
    throw new Error(`cannot reach ${url.origin}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`utree did not accept the token (${response.status}). Make an Agent token in the utree settings and pass it with --token.`);
}

export function withTarget(config: Config, target: UtreeTarget | null): Config {
  const { utree: _dropped, ...rest } = config;
  return target ? { ...rest, utree: target } : rest;
}
