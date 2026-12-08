import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';
import type { Config, Context, State } from './context.ts';
import { mirrorRoot } from './context.ts';

export const PROVIDERS: readonly ProviderId[] = ['claude', 'codex'];

/**
 * Where a set of transcripts comes from: this machine, or one (space, machine)
 * mirror. A source is the unit the user shows to or hides from AI agents.
 */
export interface Source {
  /** `local`, or `<space dir>/<host dir>` under the mirror. */
  id: string;
  kind: 'local' | 'mirror';
  space: { kind: 'personal' | 'team'; name: string };
  userName: string;
  hostName: string;
  /** The user's own history (this machine, another machine of theirs, or their copy in a team). */
  mine: boolean;
  roots: Partial<Record<ProviderId, string>>;
  /** Whether Obelisk, and so every AI agent that uses it, reads this source. */
  ai: boolean;
}

export const slug = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';

const listDirs = (dir: string) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort(); } catch { return []; }
};

/**
 * Only a personal space is shown to AI by default: it holds the user's own
 * machines. A team space holds teammates' history, and the user's own shared
 * projects again, which their personal space already covers.
 */
export const defaultAiVisible = (spaceKind: 'personal' | 'team') => spaceKind === 'personal';

/** Every source this machine can read, with the names recorded when it was downloaded. */
export function listSources(ctx: Context, config: Config, state: State): Source[] {
  const me = config.user?.name ?? 'me';
  const sources: Source[] = [{
    id: 'local', kind: 'local', space: { kind: 'personal', name: 'personal' }, userName: me, hostName: config.hostName,
    mine: true, roots: { ...ctx.roots }, ai: true,
  }];
  const pulls = Object.values(state.pulls);
  const base = mirrorRoot(ctx);
  for (const spaceDir of listDirs(base)) {
    const pulled = pulls.find((entry) => entry.dir === spaceDir);
    const spaceKind = pulled?.space?.kind ?? (spaceDir === 'personal' ? 'personal' : 'team');
    const spaceName = pulled?.space?.name ?? (spaceDir === 'personal' ? 'personal' : spaceDir.replace(/^team-/, '').replace(/-[0-9a-f]{8}$/, ''));
    for (const hostDir of listDirs(join(base, spaceDir))) {
      const known = pulled?.hosts?.[hostDir];
      // `<user>@<host>-<id8>`: the shape the puller writes, for mirrors from before names were recorded.
      const parsed = /^(.+?)@(.+)-[0-9a-f]{8}$/.exec(hostDir);
      const userName = known?.userName ?? parsed?.[1] ?? hostDir;
      const hostName = known?.hostName ?? parsed?.[2] ?? hostDir;
      const roots: Partial<Record<ProviderId, string>> = {};
      for (const provider of PROVIDERS) {
        const root = join(base, spaceDir, hostDir, provider);
        if (existsSync(root)) roots[provider] = root;
      }
      const id = `${spaceDir}/${hostDir}`;
      sources.push({
        id, kind: 'mirror', space: { kind: spaceKind, name: spaceName }, userName, hostName,
        mine: spaceKind === 'personal' || slug(userName) === slug(me),
        roots, ai: config.aiSources?.[id] ?? defaultAiVisible(spaceKind),
      });
    }
  }
  return sources;
}

/** How a source is named to an AI agent, which reads it as a warning about whose history this is. */
export function describeSource(source: Source): string {
  if (source.kind === 'local') return 'this machine';
  if (source.mine) {
    return source.space.kind === 'personal'
      ? `the user's other machine "${source.hostName}"`
      : `the user's other machine "${source.hostName}" (copy shared with team ${source.space.name})`;
  }
  return `teammate ${source.userName}'s machine "${source.hostName}" (team ${source.space.name})`;
}
