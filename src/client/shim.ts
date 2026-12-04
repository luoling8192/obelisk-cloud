import { execFileSync } from 'node:child_process';
import {
  chmodSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { dirname, extname, join } from 'node:path';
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

/**
 * Puts a small script in place of the `obelisk` command. It downloads new
 * history within a short time budget, starts an upload in the background, and
 * then runs the real Obelisk with the same arguments.
 */
export function installShim(config: Config, path = findObelisk()): Config {
  if (isShim(path)) return config;
  const real = realpathSync(path);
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
  const realCommand = original.kind === 'file' ? original.backup : real;
  const self = fileURLToPath(import.meta.url);
  const cli = join(dirname(self), `cli${extname(self)}`);
  const script = `#!/bin/sh
${MARKER}: syncs session history, then runs the real Obelisk.
"${process.execPath}" "${cli}" sync --quick --background >/dev/null 2>&1 || true
exec "${realCommand}" "$@"
`;
  writeFileSync(path, script, { mode: 0o755 });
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
