import { createReadStream, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

import type { ProviderId } from '../protocol/types.ts';
import type { Source } from './sources.ts';
import { PROVIDERS } from './sources.ts';

/**
 * Reads Claude Code and Codex transcripts for the panel. This is a viewer, not
 * a second index: Obelisk stays the search engine. Unknown record types are
 * skipped, so a newer agent version degrades to missing parts, not an error.
 */

export interface SessionSummary {
  /** Opaque, stable while the file stays where it is. */
  key: string;
  sourceId: string;
  provider: ProviderId;
  path: string;
  /** The first typed person message, or null when none is in reach (a harness wrapper, an injected turn). */
  title: string | null;
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string;
  size: number;
}

/** `at` is when the agent wrote the part; an agent message runs from its first part to its last. */
export type Part =
  | { type: 'text'; text: string; at?: string }
  | { type: 'reasoning'; text: string }
  | { type: 'tool'; id: string; name: string; input: string; output?: string; isError?: boolean; at?: string };

export interface Message { id: string; role: 'user' | 'assistant'; parts: Part[]; at?: string }

const TITLE_CHARS = 140;
const PROBE_BYTES = 2 * 1024 * 1024;
const TEXT_CHARS = 60_000;
const TOOL_CHARS = 6_000;

const clip = (value: string, max: number) => value.length <= max ? value : `${value.slice(0, max)}\n… (${value.length - max} more characters)`;
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim().slice(0, TITLE_CHARS);
const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const str = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined;

/** Text the agent harness injected into a user turn, not something the person typed. */
const isInjected = (text: string) => {
  const head = text.trimStart();
  return head.startsWith('<') || head.startsWith('# AGENTS.md') || head.startsWith('Caveat:');
};

function sessionFiles(source: Source): { provider: ProviderId; path: string }[] {
  const files: { provider: ProviderId; path: string }[] = [];
  const list = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
  const walk = (provider: ProviderId, root: string, relative: string) => {
    for (const entry of list(join(root, relative))) {
      const child = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(provider, root, child);
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push({ provider, path: child });
      // Codex compresses some transcripts; like Obelisk, read the compressed copy only when there is no plain one.
      else if (entry.isFile() && entry.name.endsWith('.jsonl.zst') && !existsSync(join(root, child.slice(0, -'.zst'.length)))) {
        files.push({ provider, path: child });
      }
    }
  };
  for (const provider of PROVIDERS) {
    const root = source.roots[provider];
    if (!root) continue;
    if (provider === 'claude') {
      // projects/<project>/<session>.jsonl; subagent transcripts sit one level deeper and belong to their session.
      for (const project of list(join(root, 'projects'))) {
        if (!project.isDirectory()) continue;
        for (const entry of list(join(root, 'projects', project.name))) {
          if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push({ provider, path: `projects/${project.name}/${entry.name}` });
        }
      }
    } else {
      walk(provider, root, 'sessions');
      walk(provider, root, 'archived_sessions');
    }
  }
  return files;
}

async function* lines(file: string, end?: number): AsyncGenerator<Record<string, unknown>> {
  const compressed = file.endsWith('.zst');
  // `end` limits bytes read; on a compressed file it would cut a frame, so there it limits decompressed lines below.
  const input = createReadStream(file, end === undefined || compressed ? {} : { end });
  const decoded = compressed ? input.pipe(createZstdDecompress()) : input;
  // pipe() does not pass a source error on; without this a file removed after listing would crash the panel.
  if (decoded !== input) input.on('error', (error) => decoded.destroy(error));
  const reader = createInterface({ input: decoded, crlfDelay: Infinity });
  let seen = 0;
  try {
    for await (const line of reader) {
      // For a compressed file `end` counts decompressed bytes, so a listing never inflates a whole archive.
      seen += Buffer.byteLength(line) + 1;
      if (compressed && end !== undefined && seen > end) break;
      if (!line) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(line); } catch { continue; } // a line cut off by `end`, or one being written
      const record = asRecord(parsed);
      if (record) yield record;
    }
  } catch (error) {
    // A compressed file whose last frame is still being written ends where its readable part ends;
    // a missing or unreadable file is still an error.
    if (!compressed || (error as NodeJS.ErrnoException).code?.startsWith('E')) throw error;
  } finally {
    // Closing the reader leaves the file open when the caller stopped early; destroy the streams too.
    reader.close();
    input.destroy();
    if (decoded !== input) decoded.destroy();
  }
}

/** Plain text of a Claude message body: a string, or text blocks. */
function claudeText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map((block) => {
    const b = asRecord(block);
    return b?.['type'] === 'text' ? str(b['text']) ?? '' : '';
  }).filter(Boolean).join('\n');
}

function codexText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content.map((block) => str(asRecord(block)?.['text']) ?? '').filter(Boolean).join('\n');
}

interface Probe { title: string | null; cwd: string | null; startedAt: string | null; hasMessages: boolean }

async function probe(provider: ProviderId, file: string): Promise<Probe> {
  const found: Probe = { title: null, cwd: null, startedAt: null, hasMessages: false };
  let summary: string | null = null;
  for await (const record of lines(file, PROBE_BYTES)) {
    const timestamp = str(record['timestamp']);
    if (provider === 'claude') {
      if (record['type'] === 'summary' && !summary) summary = str(record['summary']) ?? null;
      if (record['type'] !== 'user' && record['type'] !== 'assistant') continue;
      if (record['isSidechain'] === true) continue;
      found.hasMessages = true;
      found.startedAt ??= timestamp ?? null;
      found.cwd ??= str(record['cwd']) ?? null;
      if (!found.title && record['type'] === 'user' && record['isMeta'] !== true) {
        const text = claudeText(asRecord(record['message'])?.['content']);
        if (text && !isInjected(text)) found.title = oneLine(text);
      }
    } else {
      const payload = asRecord(record['payload']);
      if (!payload) continue;
      if (record['type'] === 'session_meta') {
        found.cwd ??= str(payload['cwd']) ?? null;
        found.startedAt ??= str(payload['timestamp']) ?? timestamp ?? null;
      } else if (record['type'] === 'event_msg' && payload['type'] === 'user_message' && !found.title) {
        const text = str(payload['message']);
        if (text && !isInjected(text)) found.title = oneLine(text);
      } else if (record['type'] === 'response_item' && payload['type'] === 'message') {
        found.hasMessages = true;
        found.startedAt ??= timestamp ?? null;
        if (!found.title && payload['role'] === 'user') {
          const text = codexText(payload['content']);
          if (text && !isInjected(text)) found.title = oneLine(text);
        }
      }
    }
    if (found.title && found.cwd && found.startedAt) break;
  }
  if (!found.title && summary) found.title = oneLine(summary);
  return found;
}

/**
 * Lists the sessions of the given sources, newest first. Probing reads the head
 * of each file once; `cache` keeps the result while the file's size and mtime hold.
 */
export async function listSessions(
  sources: readonly Source[], cache: Map<string, { size: number; mtimeMs: number; summary: SessionSummary | null }>,
): Promise<SessionSummary[]> {
  const out: SessionSummary[] = [];
  for (const source of sources) {
    for (const { provider, path } of sessionFiles(source)) {
      const absolute = join(source.roots[provider]!, path);
      let stat;
      try { stat = statSync(absolute); } catch { continue; }
      const key = `${source.id}|${provider}|${path}`;
      const hit = cache.get(key);
      if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs) {
        if (hit.summary) out.push(hit.summary);
        continue;
      }
      const found = await probe(provider, absolute);
      const summary: SessionSummary | null = found.hasMessages ? {
        key, sourceId: source.id, provider, path,
        title: found.title,
        cwd: found.cwd, startedAt: found.startedAt, updatedAt: new Date(stat.mtimeMs).toISOString(), size: stat.size,
      } : null;
      cache.set(key, { size: stat.size, mtimeMs: stat.mtimeMs, summary });
      if (summary) out.push(summary);
    }
  }
  return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

const toolResultText = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((block) => {
      const b = asRecord(block);
      if (b?.['type'] === 'text') return str(b['text']) ?? '';
      if (b?.['type'] === 'image') return '[image]';
      return '';
    }).join('\n');
  }
  return content === undefined ? '' : JSON.stringify(content);
};

const stringify = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';

/**
 * The conversation of one transcript, user turns and assistant turns. Every
 * assistant record up to the next typed user message folds into one assistant
 * message, with tool results attached to their calls.
 */
export async function readSession(provider: ProviderId, file: string): Promise<Message[]> {
  return (await readTranscript(provider, file)).messages;
}

/** What a transcript records about its session besides the conversation. A field the agent did not write stays null. */
export interface TranscriptMeta {
  sessionId: string | null;
  cwd: string | null;
  branch: string | null;
  /** Codex records the remote of the working directory; Claude Code does not. */
  repositoryUrl: string | null;
  model: string | null;
  outputTokens: number;
  startedAt: string | null;
  endedAt: string | null;
}

/** The conversation of one transcript with the facts recorded beside it, read in one pass. */
export async function readTranscript(provider: ProviderId, file: string): Promise<{ messages: Message[]; meta: TranscriptMeta }> {
  const meta: TranscriptMeta = {
    sessionId: null, cwd: null, branch: null, repositoryUrl: null, model: null, outputTokens: 0, startedAt: null, endedAt: null,
  };
  // Claude Code writes one record per content block of a response, each with the response's usage.
  const claudeOutput = new Map<string, number>();
  const messages: Message[] = [];
  const tools = new Map<string, Extract<Part, { type: 'tool' }>>();
  let current: Message | null = null;
  let seq = 0;
  const user = (text: string, at?: string) => {
    current = null;
    messages.push({ id: `m${seq++}`, role: 'user', parts: [{ type: 'text', text: clip(text, TEXT_CHARS) }], ...(at ? { at } : {}) });
  };
  const assistant = (at?: string): Message => {
    if (!current) {
      current = { id: `m${seq++}`, role: 'assistant', parts: [], ...(at ? { at } : {}) };
      messages.push(current);
    }
    return current;
  };
  const addTool = (id: string, name: string, input: unknown, at?: string) => {
    const part: Extract<Part, { type: 'tool' }> = { type: 'tool', id: id || `t${seq++}`, name, input: clip(stringify(input), TOOL_CHARS), ...(at ? { at } : {}) };
    assistant(at).parts.push(part);
    if (id) tools.set(id, part);
  };
  const addResult = (id: string, output: string, isError?: boolean) => {
    const part = tools.get(id);
    if (!part) return;
    part.output = clip(output, TOOL_CHARS);
    if (isError) part.isError = true;
  };

  for await (const record of lines(file)) {
    const at = str(record['timestamp']);
    if (provider === 'claude') {
      if ((record['type'] !== 'user' && record['type'] !== 'assistant') || record['isSidechain'] === true) continue;
      if (at) { meta.startedAt ??= at; meta.endedAt = at; }
      meta.sessionId ??= str(record['sessionId']) ?? null;
      meta.cwd ??= str(record['cwd']) ?? null;
      meta.branch = str(record['gitBranch']) ?? meta.branch;
      const body = asRecord(record['message']);
      if (record['type'] === 'assistant' && body) {
        const output = asRecord(body['usage'])?.['output_tokens'];
        if (typeof output === 'number' && output > 0) {
          // Only a response a model wrote names the session's model: the harness writes its own notices as assistant records too.
          meta.model = str(body['model']) ?? meta.model;
          claudeOutput.set(str(body['id']) ?? str(record['uuid']) ?? String(claudeOutput.size), output);
        }
      }
      if (record['isMeta'] === true) continue;
      const content = body?.['content'];
      if (record['type'] === 'user') {
        if (typeof content === 'string') { if (content.trim()) user(content, at); continue; }
        if (!Array.isArray(content)) continue;
        const typed: string[] = [];
        for (const block of content) {
          const b = asRecord(block);
          if (b?.['type'] === 'tool_result') addResult(str(b['tool_use_id']) ?? '', toolResultText(b['content']), b['is_error'] === true);
          else if (b?.['type'] === 'text') typed.push(str(b['text']) ?? '');
          else if (b?.['type'] === 'image') typed.push('[image]');
        }
        if (typed.join('').trim()) user(typed.join('\n'), at);
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const b = asRecord(block);
        if (!b) continue;
        if (b['type'] === 'text' && str(b['text'])?.trim()) assistant(at).parts.push({ type: 'text', text: clip(str(b['text'])!, TEXT_CHARS), ...(at ? { at } : {}) });
        else if (b['type'] === 'thinking' && str(b['thinking'])?.trim()) assistant(at).parts.push({ type: 'reasoning', text: clip(str(b['thinking'])!, TEXT_CHARS) });
        else if (b['type'] === 'tool_use') addTool(str(b['id']) ?? '', str(b['name']) ?? 'tool', b['input'], at);
      }
      continue;
    }

    const p = asRecord(record['payload']);
    if (!p) continue;
    if (record['type'] === 'session_meta') {
      meta.sessionId ??= str(p['id']) ?? null;
      meta.cwd ??= str(p['cwd']) ?? null;
      const git = asRecord(p['git']);
      meta.branch ??= str(git?.['branch']) ?? null;
      meta.repositoryUrl ??= str(git?.['repository_url']) ?? null;
      meta.startedAt ??= str(p['timestamp']) ?? at ?? null;
    } else if (record['type'] === 'turn_context') {
      meta.model = str(p['model']) ?? meta.model;
    } else if (record['type'] === 'event_msg' && p['type'] === 'token_count') {
      // The count is the session's running total.
      const total = asRecord(asRecord(p['info'])?.['total_token_usage'])?.['output_tokens'];
      if (typeof total === 'number') meta.outputTokens = total;
    }
    if (record['type'] !== 'response_item') continue;
    if (at) { meta.startedAt ??= at; meta.endedAt = at; }
    switch (p['type']) {
      case 'message': {
        const text = codexText(p['content']);
        if (!text.trim()) break;
        if (p['role'] === 'user') { if (!isInjected(text)) user(text, at); } else if (p['role'] === 'assistant') {
          assistant(at).parts.push({ type: 'text', text: clip(text, TEXT_CHARS), ...(at ? { at } : {}) });
        }
        break;
      }
      case 'reasoning': {
        const summary = Array.isArray(p['summary']) ? p['summary'].map((s) => str(asRecord(s)?.['text']) ?? '').join('\n') : '';
        if (summary.trim()) assistant(at).parts.push({ type: 'reasoning', text: clip(summary, TEXT_CHARS) });
        break;
      }
      case 'function_call':
      case 'custom_tool_call': {
        let input: unknown = p['arguments'] ?? p['input'];
        if (typeof input === 'string') { try { input = JSON.parse(input); } catch { /* keep the raw text */ } }
        addTool(str(p['call_id']) ?? '', str(p['name']) ?? 'tool', input, at);
        break;
      }
      case 'local_shell_call':
        addTool(str(p['call_id']) ?? '', 'shell', asRecord(p['action'])?.['command'] ?? p['action'], at);
        break;
      case 'web_search_call':
        addTool('', 'web_search', asRecord(p['action'])?.['query'] ?? p['action'], at);
        break;
      case 'function_call_output':
      case 'custom_tool_call_output': {
        const output = p['output'];
        const text = typeof output === 'string' ? output : str(asRecord(output)?.['content']) ?? stringify(output);
        addResult(str(p['call_id']) ?? '', text);
        break;
      }
    }
  }
  for (const output of claudeOutput.values()) meta.outputTokens += output;
  return { messages, meta };
}
