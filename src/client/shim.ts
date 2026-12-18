import { execFileSync } from 'node:child_process';
import {
  chmodSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Config } from './context.ts';

const MARKER = '# obelisk-cloud shim';

function findObelisk(): string {
  try {
    return execFileSync('sh', ['-c', 'command -v obelisk'], { encoding: 'utf8' }).trim();
  } catch {
    throw new Error('`obelisk` is not on PATH; install it with `npm install --global @obelisk-apps/cli`');
  }
}

const isShim = (path: string) => {
  try { return readFileSync(path, 'utf8').includes(MARKER); } catch { return false; }
};

function shimScript(original: NonNullable<Config['shim']>['original'], path: string): string {
  const realCommand = original.kind === 'file' ? original.backup : resolve(dirname(path), original.target);
  const self = fileURLToPath(import.meta.url);
  const cli = join(dirname(self), `cli${extname(self)}`);
  const node = `"${process.execPath}" --disable-warning=ExperimentalWarning "${cli}"`;
  return `#!/bin/sh
${MARKER}: syncs session history, then runs the real Obelisk and labels results from other machines.
${node} sync --quick --background >/dev/null 2>&1 || true
exec ${node} hook-run "${realCommand}" "$@"
`;
}

/**
 * Puts a small script in place of the `obelisk` command. It downloads new
 * history within a short time budget, starts an upload in the background, and
 * then runs the real Obelisk with the same arguments, labelling search results
 * that come from other machines or people. Installing again over an older
 * script rewrites it.
 */
export function installShim(config: Config, path = findObelisk()): Config {
  if (isShim(path)) {
    if (!config.shim || config.shim.path !== path) return config;
    writeFileSync(path, shimScript(config.shim.original, path), { mode: 0o755 });
    return config;
  }
  const stat = lstatSync(path);
  let original: NonNullable<Config['shim']>['original'];
  if (stat.isSymbolicLink()) {
    original = { kind: 'symlink', target: readlinkSync(path) };
    unlinkSync(path);
  } else {
    const backup = `${path}.obelisk-cloud-original`;
    renameSync(path, backup);
    original = { kind: 'file', backup };
  }
  writeFileSync(path, shimScript(original, path), { mode: 0o755 });
  chmodSync(path, 0o755);
  return { ...config, shim: { path, original } };
}

export function uninstallShim(config: Config): Config {
  const shim = config.shim;
  if (!shim) return config;
  if (isShim(shim.path)) {
    unlinkSync(shim.path);
    if (shim.original.kind === 'symlink') symlinkSync(shim.original.target, shim.path);
    else renameSync(shim.original.backup, shim.path);
  }
  const { shim: _removed, ...rest } = config;
  return rest;
}

export const shimInstalled = (config: Config) => config.shim !== undefined && isShim(config.shim.path);

const realPath = (path: string) => {
  try { return realpathSync(path); } catch { return path; }
};

/**
 * The `obelisk` that this PATH runs instead of the installed hook, or null when
 * the hook is what runs. A PATH that lists another Obelisk first (for example
 * the Node install directory that an agent runtime puts in front) skips the
 * hook, and then no sync starts.
 */
export function shimBypassedBy(config: Config, path = process.env['PATH'] ?? ''): string | null {
  if (!shimInstalled(config)) return null;
  let found: string;
  try {
    found = execFileSync('sh', ['-c', 'command -v obelisk'], { encoding: 'utf8', env: { ...process.env, PATH: path } }).trim();
  } catch {
    return null;
  }
  return found && realPath(found) !== realPath(config.shim!.path) ? found : null;
}
