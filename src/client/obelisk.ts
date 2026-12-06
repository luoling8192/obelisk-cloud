import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';
import type { Context } from './context.ts';
import { mirrorRoot, writeJsonFile } from './context.ts';

/** Obelisk reads a list of roots per provider from this release on. */
export const MIN_OBELISK_VERSION = '0.4.0';

/** Mirror directories that hold transcripts of one provider, one per (space, machine). */
export function mirrorRoots(ctx: Context, provider: ProviderId): string[] {
  const roots: string[] = [];
  const base = mirrorRoot(ctx);
  const list = (dir: string) => { try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; } };
  for (const space of list(base)) {
    for (const host of list(join(base, space))) {
      const root = join(base, space, host, provider);
      if (existsSync(root)) roots.push(root);
    }
  }
  return roots.sort();
}

/**
 * Lists the mirror directories in Obelisk's settings next to the local root,
 * so the next `obelisk` call indexes them. Every other setting is kept.
 * Returns true when the file changed.
 */
export function registerMirrorRoots(ctx: Context): boolean {
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(readFileSync(ctx.obeliskSettingsPath, 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not a JSON object');
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error(`cannot update ${ctx.obeliskSettingsPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const rootsValue = settings['providerRoots'];
  const providerRoots: Record<string, unknown> = rootsValue !== null && typeof rootsValue === 'object' && !Array.isArray(rootsValue)
    ? { ...(rootsValue as Record<string, unknown>) } : {};
  const mirrorPrefix = mirrorRoot(ctx) + sep;
  let changed = false;
  for (const provider of ['claude', 'codex'] as const) {
    const mirrors = mirrorRoots(ctx, provider);
    const current = providerRoots[provider] ?? settings[`${provider}Dir`];
    const existing = (Array.isArray(current) ? current : current == null ? [] : [current])
      .filter((item): item is string => typeof item === 'string');
    const local = existing.filter((item) => !item.startsWith(mirrorPrefix));
    if (mirrors.length === 0 && local.length === existing.length) continue;
    // An array is the complete set of roots, so the machine's own root must be in it.
    const next = [...(local.length > 0 ? local : [ctx.roots[provider]]), ...mirrors];
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    providerRoots[provider] = next;
    changed = true;
  }
  if (changed) writeJsonFile(ctx.obeliskSettingsPath, { ...settings, providerRoots }, 0o644);
  return changed;
}

export function obeliskVersion(binary = 'obelisk'): string | null {
  try {
    return execFileSync(binary, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
}

export function versionAtLeast(version: string, minimum: string): boolean {
  const parse = (value: string) => value.split('-')[0]!.split('.').map((part) => Number(part) || 0);
  const [a, b] = [parse(version), parse(minimum)];
  for (let i = 0; i < 3; i++) {
    if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  }
  return true;
}
