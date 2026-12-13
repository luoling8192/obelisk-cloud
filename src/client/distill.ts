import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Config, Context, State } from './context.ts';
import { writeJsonFile } from './context.ts';
import { listSources, type Source } from './sources.ts';
import { listSessions, readSession, type Message, type SessionSummary } from './transcripts.ts';

export type DiscoverKind = 'decision' | 'shipped' | 'incident' | 'research' | 'update';

export interface DistilledTurn {
  id: string;
  r: 'u' | 'a';
  text: string;
  at: string;
}

export interface ObeliskFeedEvent {
  eventId: string;
  obeliskRef: {
    spaceId: string;
    spaceName: string;
    sourceId: string;
    sessionKey: string;
    provider: string;
    messageId: string;
    userName: string;
    hostName: string;
  };
  agent: string;
  project: string;
  branch: string | null;
  headline: string;
  kind: DiscoverKind;
  pendingAsk: string | null;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D';
  body: string;
  contextBefore: DistilledTurn[];
  contextAfter: DistilledTurn[];
  turnCount: number;
  toolCallsFolded: number;
  prs: string[];
  at: string;
}

export interface ObeliskFeedBundle {
  schemaVersion: 1;
  machine: string;
  pushedAt: string;
  events: ObeliskFeedEvent[];
}

export interface DistillCursorEntry {
  size: number;
  updatedAt: string;
  contentHash: string;
  eventId: string;
  pushedAt: string;
}

export interface DistillState {
  version: 1;
  sessions: Record<string, DistillCursorEntry>;
}

export interface DistillOptions {
  /** Restrict to one team space name (defaults to all team spaces). */
  team?: string;
  /** Opt-in to also distill personal/local sessions; team-only by default to protect privacy. */
  includePersonal?: boolean;
  /** Ignore saved incremental cursor and re-emit all eligible sessions. */
  reset?: boolean;
  /** Compute events without updating `distill-state.json`. */
  dryRun?: boolean;
  /** Maximum events to emit in one batch (default 100). */
  limit?: number;
}

export interface DistillRunResult {
  bundle: ObeliskFeedBundle;
  scannedSources: number;
  scannedSessions: number;
  skippedUnchanged: number;
  emitted: number;
  statePath: string;
}

const LOW_SIGNAL_RE = /^(好的|收到|明白|了解|已收到|done\.?|ok\.?|got it\.?|thanks\.?)\s*[。！!.]*$/i;
const HARNESS_TITLE_RE = /^(Read the brief|You are |Implement |Fix |Check |Continue |Please |Run |<\/?[a-z])/i;

const SECRET_PATTERNS: [RegExp, string][] = [
  [/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[redacted-key]'],
  [/\b(ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[redacted-gh-token]'],
  [/\b(xox[baprs]-[A-Za-z0-9-]{16,})\b/g, '[redacted-slack-token]'],
  [/\b(Bearer\s+)[A-Za-z0-9._-]{20,}/gi, '$1[redacted-token]'],
];

const HOME_PATH_RE = /(?:\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+|\/root)(?=\/)/g;

const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim();
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Remove obvious local credentials and personal home directory prefixes before leaving this machine. */
export function sanitizeText(raw: string): string {
  let out = raw.replace(HOME_PATH_RE, '~');
  for (const [pattern, replacement] of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function projectNameOf(cwd: string | null, sessionPath: string): string {
  if (cwd) {
    const clean = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    const gitMatch = /\/(?:git|Git)\/([^/]+\/[^/]+)/.exec(clean);
    if (gitMatch) return gitMatch[1]!;
    const projMatch = /\/(?:projects|Projects|work)\/([^/]+)/.exec(clean);
    if (projMatch) return projMatch[1]!;
    const parts = clean.split('/').filter(Boolean);
    if (parts.length >= 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
    if (parts.length === 1) return parts[0]!;
  }
  const slug = sessionPath.split('/')[1];
  return slug ? slug.replace(/^-+/, '').replace(/-/g, '/').slice(0, 48) : 'workspace';
}

function messageText(msg: Message): string {
  return msg.parts
    .filter((p): p is Extract<Message['parts'][number], { type: 'text' }> => p.type === 'text')
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

function toolCountOf(messages: Message[]): number {
  let count = 0;
  for (const m of messages) {
    for (const p of m.parts) {
      if (p.type === 'tool') count += 1;
    }
  }
  return count;
}

function pickFeaturedAssistantTurn(messages: Message[]): { message: Message; index: number; text: string } | null {
  const candidates: { message: Message; index: number; text: string; rank: number }[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role !== 'assistant') continue;
    const text = messageText(m).trim();
    if (text.length < 32 || LOW_SIGNAL_RE.test(text)) continue;
    let rank = -((messages.length - 1 - i) * 14) + Math.min(30, text.length / 20);
    if (/\*\*|##|\n- |\n1\. |\| ---/.test(text)) rank += 16;
    if (/结论|总结|待处理|等你|确认|完成|通过|根因|上线|发布/.test(text)) rank += 14;
    candidates.push({ message: m, index: i, text, rank });
    if (candidates.length >= 6) break;
  }
  if (candidates.length === 0) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      const text = messageText(m).trim();
      if (m.role === 'assistant' && text.length > 0) return { message: m, index: i, text };
    }
    return null;
  }
  candidates.sort((a, b) => b.rank - a.rank);
  return candidates[0]!;
}

function deriveHeadline(session: SessionSummary, body: string): string {
  const raw = oneLine(session.title);
  if (raw && raw.length >= 4 && !HARNESS_TITLE_RE.test(raw) && !raw.startsWith('/') && raw !== '(no message text)') {
    return raw.length > 72 ? `${raw.slice(0, 72)}…` : raw;
  }
  for (const line of body.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const h = /^#{1,3}\s+(.+)$/.exec(trimmed);
    if (h) return oneLine(h[1]!).slice(0, 72);
    const b = /^\*\*([^*]{4,72})\*\*/.exec(trimmed);
    if (b) return oneLine(b[1]!);
  }
  const fallback = oneLine(body);
  return fallback.length > 64 ? `${fallback.slice(0, 64)}…` : fallback || 'Agent 动态';
}

function classify(body: string, headline: string): { kind: DiscoverKind; pendingAsk: string | null } {
  const tail = body.slice(-520);
  const combined = `${headline}\n${body.slice(0, 480)}`;
  const numberedPending = /(?:待处理|待确认|待办|等你决定|等你拍板|还差)[：:]\s*\n([\s\S]{10,400})/.exec(body);
  if (numberedPending) {
    const items = numberedPending[1]!.split('\n').filter((l) => /^\s*(?:\d+\.|[-*])\s+/.test(l));
    const first = items[0] ? oneLine(items[0].replace(/^\s*(?:\d+\.|[-*])\s+/, '')) : '';
    const hint = items.length > 1 ? `${items.length} 项待确认 · ${first.slice(0, 42)}` : first.slice(0, 56);
    return { kind: 'decision', pendingAsk: hint || '含待确认事项' };
  }
  if (/(等你决定|等你拍板|等你确认|你来定|是否需要|要不要|请确认|同意的话|需要你)/.test(tail)) {
    const askLine = tail
      .split('\n')
      .map((l) => oneLine(l))
      .find((l) => l.length > 8 && /(等你|是否|要不要|请确认|你来定|拍板|同意|？|\?)/.test(l));
    return { kind: 'decision', pendingAsk: askLine ? askLine.slice(0, 58) : '等待回应' };
  }
  if (/(已完成|已发布|已合并|已上线|已验收|已交付|全部通过|修好|通过：)/.test(body)) {
    return { kind: 'shipped', pendingAsk: null };
  }
  if (/(5xx|告警|故障|根因|报错|崩溃|抖动|排查|负载|WindowServer|内存|OOM|死锁|回归|失败|error)/i.test(combined)) {
    return { kind: 'incident', pendingAsk: null };
  }
  if (/(调研|核对|对比|结论先行|分析|架构|方案|评估|选型|设计)/.test(combined)) {
    return { kind: 'research', pendingAsk: null };
  }
  return { kind: 'update', pendingAsk: null };
}

function scoreEvent(kind: DiscoverKind, body: string, pendingAsk: string | null, toolCallsFolded: number, prs: string[]): { score: number; grade: 'A' | 'B' | 'C' | 'D' } {
  let score = 48;
  if (body.length >= 200) score += 12;
  if (/\*\*|##|\n- |\n1\. |\| ---/.test(body)) score += 10;
  if (pendingAsk || kind === 'decision' || kind === 'incident') score += 10;
  if (prs.length > 0) score += 8;
  if (toolCallsFolded >= 5) score += 6;
  const clamped = Math.max(25, Math.min(96, Math.round(score)));
  const grade: 'A' | 'B' | 'C' | 'D' = clamped >= 80 ? 'A' : clamped >= 65 ? 'B' : clamped >= 50 ? 'C' : 'D';
  return { score: clamped, grade };
}

function extractPrRefs(text: string, project: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/(?:([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+))?#(\d{1,6})\b/g)) {
    const repo = m[1] || project;
    found.add(`${repo}#${m[2]}`);
    if (found.size >= 5) break;
  }
  return [...found];
}

export function distillStatePath(ctx: Context): string {
  return join(ctx.cloudHome, 'distill-state.json');
}

export function loadDistillState(ctx: Context): DistillState {
  try {
    const parsed = JSON.parse(readFileSync(distillStatePath(ctx), 'utf8')) as Partial<DistillState>;
    return { version: 1, sessions: parsed.sessions ?? {} };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, sessions: {} };
    throw error;
  }
}

export function saveDistillState(ctx: Context, state: DistillState): void {
  writeJsonFile(distillStatePath(ctx), state);
}

/**
 * Incrementally distills decrypted team-space sessions on this client machine
 * into sanitized Comitree Discover events without breaking Obelisk Cloud's E2EE boundary.
 */
export async function distillForComitree(
  ctx: Context,
  config: Config,
  syncState: State,
  options: DistillOptions = {},
): Promise<DistillRunResult> {
  const allSources = listSources(ctx, config, syncState);
  const eligibleSources: Source[] = allSources.filter((src) => {
    if (options.team) {
      return src.space.kind === 'team' && src.space.name === options.team;
    }
    if (options.includePersonal) return true;
    return src.space.kind === 'team';
  });

  const cursor = options.reset ? { version: 1 as const, sessions: {} } : loadDistillState(ctx);
  const nextSessions: Record<string, DistillCursorEntry> = { ...cursor.sessions };
  const probeCache = new Map<string, { size: number; mtimeMs: number; summary: SessionSummary | null }>();
  const sessions = await listSessions(eligibleSources, probeCache);
  const sourceById = new Map(eligibleSources.map((s) => [s.id, s]));

  const events: ObeliskFeedEvent[] = [];
  const limit = options.limit ?? 100;
  let skippedUnchanged = 0;

  for (const session of sessions) {
    if (events.length >= limit) break;
    const prev = cursor.sessions[session.key];
    if (prev && prev.size === session.size && prev.updatedAt === session.updatedAt) {
      skippedUnchanged += 1;
      continue;
    }

    const source = sourceById.get(session.sourceId);
    const root = source?.roots[session.provider];
    if (!source || !root) continue;

    let messages: Message[];
    try {
      messages = await readSession(session.provider, join(root, session.path));
    } catch {
      continue;
    }

    const picked = pickFeaturedAssistantTurn(messages);
    if (!picked) continue;

    const cleanBody = sanitizeText(picked.text).slice(0, 6_000);
    const contentHash = sha256(`${picked.message.id}:${cleanBody}`);
    if (prev && prev.contentHash === contentHash) {
      nextSessions[session.key] = { ...prev, size: session.size, updatedAt: session.updatedAt };
      skippedUnchanged += 1;
      continue;
    }

    const project = projectNameOf(session.cwd, session.path);
    const headline = sanitizeText(deriveHeadline(session, cleanBody));
    const { kind, pendingAsk } = classify(cleanBody, headline);
    const toolCallsFolded = toolCountOf(messages);
    const prs = extractPrRefs(cleanBody, project);
    const { score, grade } = scoreEvent(kind, cleanBody, pendingAsk, toolCallsFolded, prs);

    const before: DistilledTurn[] = [];
    for (let i = picked.index - 1; i >= 0 && before.length < 3; i--) {
      const m = messages[i]!;
      const t = sanitizeText(messageText(m)).trim();
      if (!t) continue;
      before.unshift({ id: m.id, r: m.role === 'user' ? 'u' : 'a', text: t.slice(0, 800), at: m.at ?? session.updatedAt });
    }
    const after: DistilledTurn[] = [];
    for (let i = picked.index + 1; i < messages.length && after.length < 2; i++) {
      const m = messages[i]!;
      const t = sanitizeText(messageText(m)).trim();
      if (!t) continue;
      after.push({ id: m.id, r: m.role === 'user' ? 'u' : 'a', text: t.slice(0, 800), at: m.at ?? session.updatedAt });
    }

    const agent = session.provider === 'claude' ? 'Claude Code' : 'Codex';
    const eventId = `obc-${sha256(`${source.id}:${session.path}:${picked.message.id}`).slice(0, 16)}`;
    const at = picked.message.at ?? session.updatedAt;
    const spaceId = source.id.split('/')[0] ?? source.space.name;

    events.push({
      eventId,
      obeliskRef: {
        spaceId,
        spaceName: source.space.name,
        sourceId: source.id,
        sessionKey: session.path,
        provider: session.provider,
        messageId: picked.message.id,
        userName: source.userName,
        hostName: source.hostName,
      },
      agent,
      project,
      branch: null,
      headline,
      kind,
      pendingAsk,
      score,
      grade,
      body: cleanBody,
      contextBefore: before,
      contextAfter: after,
      turnCount: messages.length,
      toolCallsFolded,
      prs,
      at,
    });

    nextSessions[session.key] = {
      size: session.size,
      updatedAt: session.updatedAt,
      contentHash,
      eventId,
      pushedAt: new Date().toISOString(),
    };
  }

  const pushedAt = new Date().toISOString();
  const bundle: ObeliskFeedBundle = {
    schemaVersion: 1,
    machine: config.hostName,
    pushedAt,
    events,
  };

  if (!options.dryRun) {
    saveDistillState(ctx, { version: 1, sessions: nextSessions });
  }

  return {
    bundle,
    scannedSources: eligibleSources.length,
    scannedSessions: sessions.length,
    skippedUnchanged,
    emitted: events.length,
    statePath: distillStatePath(ctx),
  };
}

/** POST an incremental distilled bundle to a Comitree ingest webhook endpoint. */
export async function pushDistilledBundle(
  endpoint: string,
  bundle: ObeliskFeedBundle,
  token?: string,
): Promise<{ status: number; accepted: number }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (token) headers['authorization'] = `Bearer ${token}`;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(bundle),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`Comitree ingest refused (${response.status}): ${detail.slice(0, 200) || response.statusText}`);
  }
  let accepted = bundle.events.length;
  try {
    const body = (await response.json()) as { accepted?: number };
    if (typeof body.accepted === 'number') accepted = body.accepted;
  } catch {
    // plain 200/204 response is valid
  }
  return { status: response.status, accepted };
}

/** Write distilled events to `.json` or Comitree's `window.OBELISK_FEED = ...;` `.js` bundle. */
export function writeDistilledOutput(outPath: string, bundle: ObeliskFeedBundle): void {
  mkdirSync(dirname(outPath), { recursive: true });
  if (outPath.endsWith('.js')) {
    writeFileSync(outPath, `window.OBELISK_FEED = ${JSON.stringify(bundle)};\n`, 'utf8');
  } else {
    writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
  }
}
