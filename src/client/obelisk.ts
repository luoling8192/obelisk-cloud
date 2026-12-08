import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { sep } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';
import type { Context } from './context.ts';
import { loadConfig, loadState, mirrorRoot, writeJsonFile } from './context.ts';
import { listSources, PROVIDERS } from './sources.ts';

/** Obelisk reads a list of roots per provider from this release on. */
export const MIN_OBELISK_VERSION = '0.4.0';

/** Mirror directories of one provider that AI agents may read, one per (space, machine) shown to them. */
export function mirrorRoots(ctx: Context, provider: ProviderId): string[] {
  return listSources(ctx, loadConfig(ctx), loadState(ctx))
    .filter((source) => source.kind === 'mirror' && source.ai && source.roots[provider])
    .map((source) => source.roots[provider]!)
    .sort();
}

/**
 * Lists the mirror directories shown to AI in Obelisk's settings next to the
 * local root, so the next `obelisk` call indexes them. Every other setting is kept.
 * `removed` names mirror roots taken out: Obelisk keeps their sessions in its
 * index until a full `obelisk --build`.
 */
export function registerMirrorRoots(ctx: Context): { changed: boolean; removed: string[] } {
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
  const removed: string[] = [];
  for (const provider of PROVIDERS) {
    const mirrors = mirrorRoots(ctx, provider);
    const current = providerRoots[provider] ?? settings[`${provider}Dir`];
    const existing = (Array.isArray(current) ? current : current == null ? [] : [current])
      .filter((item): item is string => typeof item === 'string');
    const local = existing.filter((item) => !item.startsWith(mirrorPrefix));
    if (mirrors.length === 0 && local.length === existing.length) continue;
    // An array is the complete set of roots, so the machine's own root must be in it.
    const next = [...(local.length > 0 ? local : [ctx.roots[provider]]), ...mirrors];
    if (JSON.stringify(next) === JSON.stringify(current)) continue;
    removed.push(...existing.filter((item) => item.startsWith(mirrorPrefix) && !mirrors.includes(item)));
    providerRoots[provider] = next;
    changed = true;
  }
  if (changed) writeJsonFile(ctx.obeliskSettingsPath, { ...settings, providerRoots }, 0o644);
  return { changed, removed };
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
