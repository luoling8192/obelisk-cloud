import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';
import type { Context, State } from './context.ts';

export interface SourceFile {
  provider: ProviderId;
  /** Relative to the provider root, forward slashes. */
  path: string;
  absolute: string;
  /** `append` files grow line by line; `replace` files are small and rewritten whole. */
  mode: 'append' | 'replace';
  size: number;
  mtimeMs: number;
}

const MAX_REPLACE_BYTES = 1024 * 1024;
const PROJECT_PROBE_BYTES = 256 * 1024;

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

function probeProject(file: SourceFile): string | null {
  let fd: number;
  try { fd = openSync(file.absolute, 'r'); } catch { return null; }
  try {
    const buffer = Buffer.alloc(Math.min(file.size, PROJECT_PROBE_BYTES));
    const read = readSync(fd, buffer, 0, buffer.byteLength, 0);
    for (const line of buffer.subarray(0, read).toString('utf8').split('\n')) {
      if (!line.includes('"cwd"')) continue;
      try {
        const record = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
        const cwd = typeof record.cwd === 'string' ? record.cwd : record.payload?.cwd;
        if (typeof cwd === 'string' && cwd.startsWith('/')) return cwd;
      } catch { /* a cut-off or foreign line */ }
    }
    return null;
  } finally {
    closeSync(fd);
  }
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
  if (file.mode === 'append') project = probeProject(file);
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
