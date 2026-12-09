import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { constants as zstdConstants, zstdDecompressSync } from 'node:zlib';
import { join } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';
import type { Context, State } from './context.ts';

export interface SourceFile {
  provider: ProviderId;
  /** Relative to the provider root, forward slashes. */
  path: string;
  absolute: string;
  /**
   * `append` files grow line by line; `replace` files are small and rewritten whole;
   * `binary` files (Codex's zstd-compressed transcripts) grow by whole frames and are sent as they are.
   */
  mode: 'append' | 'replace' | 'binary';
  size: number;
  mtimeMs: number;
}

const MAX_REPLACE_BYTES = 1024 * 1024;
const PROJECT_PROBE_BYTES = 256 * 1024;
const ZST_HEAD_BYTES = 256 * 1024;
const ZST_MAX_OUTPUT = 32 * 1024 * 1024;

function readHead(path: string, length: number): Buffer {
  const fd = openSync(path, 'r');
  try {
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0));
  } finally {
    closeSync(fd);
  }
}

function walk(root: string, relative: string, visit: (relative: string, size: number, mtimeMs: number) => void, skipDirs: ReadonlySet<string>): void {
  let entries;
  try {
    entries = readdirSync(join(root, relative), { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (!skipDirs.has(entry.name)) walk(root, child, visit, skipDirs);
    } else if (entry.isFile()) {
      try {
        const stat = statSync(join(root, child));
        visit(child, stat.size, stat.mtimeMs);
      } catch { /* removed while scanning */ }
    }
  }
}

/** Lists the transcript files worth syncing. Memory notes and bulky tool output stay local. */
export function scanSources(ctx: Context): SourceFile[] {
  const files: SourceFile[] = [];
  const add = (provider: ProviderId, base: string, skip: string[]) => {
    walk(ctx.roots[provider], base, (path, size, mtimeMs) => {
      const absolute = join(ctx.roots[provider], path);
      if (path.endsWith('.jsonl')) files.push({ provider, path, absolute, mode: 'append', size, mtimeMs });
      else if (provider === 'codex' && path.endsWith('.jsonl.zst')) files.push({ provider, path, absolute, mode: 'binary', size, mtimeMs });
      else if (provider === 'claude' && path.endsWith('.json') && size <= MAX_REPLACE_BYTES) {
        files.push({ provider, path, absolute, mode: 'replace', size, mtimeMs });
      }
    }, new Set(skip));
  };
  add('claude', 'projects', ['memory', 'tool-results']);
  add('codex', 'sessions', []);
  add('codex', 'archived_sessions', []);
  return files;
}

/** The first part of a transcript as text; a compressed one is decompressed when it is small enough. */
function headText(file: SourceFile): string | null {
  if (file.mode === 'binary') {
    // Decompress only the head: the project is in the first record, and the whole file can be
    // hundreds of megabytes. A very compressible head can still expand a lot, so the compressed
    // slice shrinks until its output fits.
    for (let take = Math.min(file.size, ZST_HEAD_BYTES); take > 0; take = take > 512 ? Math.floor(take / 4) : 0) {
      try {
        const out = zstdDecompressSync(readHead(file.absolute, take), {
          finishFlush: zstdConstants.ZSTD_e_continue, maxOutputLength: ZST_MAX_OUTPUT,
        });
        return out.subarray(0, PROJECT_PROBE_BYTES).toString('utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') return null;
      }
    }
    return null;
  }
  let fd: number;
  try { fd = openSync(file.absolute, 'r'); } catch { return null; }
  try {
    const buffer = Buffer.alloc(Math.min(file.size, PROJECT_PROBE_BYTES));
    const read = readSync(fd, buffer, 0, buffer.byteLength, 0);
    return buffer.subarray(0, read).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

function probeProject(file: SourceFile): string | null {
  const text = headText(file);
  if (text === null) return null;
  for (const line of text.split('\n')) {
    if (!line.includes('"cwd"')) continue;
    try {
      const record = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
      const cwd = typeof record.cwd === 'string' ? record.cwd : record.payload?.cwd;
      if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd;
    } catch { /* a cut-off or foreign line */ }
  }
  return null;
}

/**
 * The project directory a transcript was recorded in, read from the transcript itself.
 * Files next to a Claude session (subagent metadata, archive markers) take the session's project.
 * Unknown stays unknown: such a file syncs to the owner's machines but is never shared.
 */
export function projectOf(file: SourceFile, state: State, byKey: ReadonlyMap<string, SourceFile>): string | null {
  const key = `${file.provider}:${file.path}`;
  const cached = state.projects[key];
  if (cached !== undefined) return cached;
  let project: string | null = null;
  if (file.mode !== 'replace') project = probeProject(file);
  if (project === null && file.provider === 'claude') {
    const parts = file.path.split('/');
    if (parts.length > 3 && parts[0] === 'projects') {
      const session = byKey.get(`claude:projects/${parts[1]}/${parts[2]}.jsonl`);
      if (session && session !== file) project = projectOf(session, state, byKey);
    }
  }
  if (project !== null) state.projects[key] = project;
  return project;
}

export function isInside(project: string, directory: string): boolean {
  return project === directory || project.startsWith(directory.endsWith('/') ? directory : `${directory}/`);
}
