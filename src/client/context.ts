import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import type { ProviderId } from '../protocol/types.ts';

export interface Share { project: string; spaceId: string }

export interface Config {
  server?: string;
  token?: string;
  user?: { id: string; name: string };
  hostId: string;
  hostName: string;
  personalSpaceId?: string;
  /** The account's encryption key, base64. It never leaves the user's machines unwrapped. */
  accountKey?: string;
  /** Project directories whose sessions also go to a team space. */
  shares: Share[];
  /** Project directories that never leave this machine. */
  excludes: string[];
  shim?: { path: string; original: { kind: 'symlink'; target: string } | { kind: 'file'; backup: string } };
  /** Sources (see sources.ts) the user showed to or hid from AI agents; others follow the default. */
  aiSources?: Record<string, boolean>;
  /** The utree workspace that gets the index of this machine's sessions (see utree.ts). */
  utree?: { endpoint: string; token: string; since: string };
}

export interface UploadState {
  gen: number;
  uploaded: number;
  /** sha256 of the last bytes before `uploaded` (append mode) or of the whole file (replace mode). */
  check: string;
  size: number;
  mtimeMs: number;
}

export interface State {
  uploads: Record<string, Record<string, UploadState>>;
  projects: Record<string, string>;
  pulls: Record<string, {
    cursor: number;
    dir: string;
    streams: Record<string, { gen: number; size: number }>;
    space?: { kind: 'personal' | 'team'; name: string };
    /** Mirror directory name of each machine -> who it belongs to, as the server named them. */
    hosts?: Record<string, { userName: string; hostName: string; hostId: string }>;
  }>;
  lastQuickSyncMs?: number;
}

/** Every path the client touches, so tests can point one process at several fake machines. */
export interface Context {
  cloudHome: string;
  roots: Record<ProviderId, string>;
  obeliskSettingsPath: string;
}

/** Variables that move the paths below. A background service must get the same values as the shell that installed it. */
export const CONTEXT_ENV = ['OBELISK_HOME', 'OBC_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'] as const;

export function defaultContext(env: NodeJS.ProcessEnv = process.env): Context {
  const home = homedir();
  const obeliskHome = resolve(env['OBELISK_HOME'] || join(home, '.obelisk'));
  return {
    cloudHome: resolve(env['OBC_HOME'] || join(obeliskHome, 'cloud')),
    roots: {
      claude: resolve(env['CLAUDE_CONFIG_DIR'] || join(home, '.claude')),
      codex: resolve(env['CODEX_HOME'] || join(home, '.codex')),
    },
    obeliskSettingsPath: join(obeliskHome, 'settings.json'),
  };
}

export const mirrorRoot = (ctx: Context) => join(ctx.cloudHome, 'mirror');

export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function writeJsonFile(path: string, value: unknown, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  renameSync(tmp, path);
}

export function loadConfig(ctx: Context): Config {
  const saved = readJsonFile<Partial<Config>>(join(ctx.cloudHome, 'config.json')) ?? {};
  return {
    ...saved,
    hostId: saved.hostId ?? randomUUID(),
    hostName: saved.hostName ?? hostname(),
    shares: saved.shares ?? [],
    excludes: saved.excludes ?? [],
  };
}

export function saveConfig(ctx: Context, config: Config): void {
  mkdirSync(ctx.cloudHome, { recursive: true, mode: 0o700 });
  chmodSync(ctx.cloudHome, 0o700);
  writeJsonFile(join(ctx.cloudHome, 'config.json'), config);
}

export function loadState(ctx: Context): State {
  const saved = readJsonFile<Partial<State>>(join(ctx.cloudHome, 'state.json')) ?? {};
  return { ...saved, uploads: saved.uploads ?? {}, projects: saved.projects ?? {}, pulls: saved.pulls ?? {} };
}

export function saveState(ctx: Context, state: State): void {
  writeJsonFile(join(ctx.cloudHome, 'state.json'), state);
}

export function requireLogin(config: Config): asserts config is Config & Required<Pick<Config, 'server' | 'token' | 'user' | 'personalSpaceId'>> {
  if (!config.server || !config.token || !config.user || !config.personalSpaceId) {
    throw new Error('not logged in: run `obc register --server <url> --name <you>` or `obc login --server <url> --code <code>`');
  }
}
