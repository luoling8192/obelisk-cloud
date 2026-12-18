import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/** systemd unit name and launchd label of the background sync. */
export const SERVICE_NAME = 'obelisk-cloud-watch';
export const LAUNCHD_LABEL = 'dev.obelisk-cloud.watch';
export const DEFAULT_SERVICE_INTERVAL_SECONDS = 120;

export type ServiceManager =
  | { kind: 'systemd'; scope: 'system' | 'user' }
  | { kind: 'launchd' };

export interface ServiceSpec {
  /** Absolute command line that runs `obc watch`. */
  command: string[];
  intervalSeconds: number;
  /** Variables the service needs; launchd and system units do not inherit the login shell. */
  env: Record<string, string>;
  logPath: string;
}

export interface ServiceFile { path: string; content: string }

export interface ServiceStatus { installed: boolean; running: boolean; path: string; manager: ServiceManager }

/** Picks the service manager of this machine, or null when it has none that `obc` supports. */
export function detectManager(platform: NodeJS.Platform = process.platform, uid = process.getuid?.() ?? -1): ServiceManager | null {
  if (platform === 'darwin') return { kind: 'launchd' };
  if (platform === 'linux') return { kind: 'systemd', scope: uid === 0 ? 'system' : 'user' };
  return null;
}

export function serviceFilePath(manager: ServiceManager, home = homedir()): string {
  if (manager.kind === 'launchd') return join(home, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
  return manager.scope === 'system'
    ? `/etc/systemd/system/${SERVICE_NAME}.service`
    : join(home, '.config', 'systemd', 'user', `${SERVICE_NAME}.service`);
}

/** systemd splits ExecStart on spaces, so each argument is quoted. */
const systemdQuote = (arg: string) => `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

const xmlEscape = (value: string) => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function renderServiceFile(manager: ServiceManager, spec: ServiceSpec, home = homedir()): ServiceFile {
  const path = serviceFilePath(manager, home);
  const args = [...spec.command, 'watch', '--interval', String(spec.intervalSeconds)];
  if (manager.kind === 'launchd') {
    const env = Object.entries(spec.env)
      .map(([key, value]) => `    <key>${xmlEscape(key)}</key>\n    <string>${xmlEscape(value)}</string>`).join('\n');
    const content = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((arg) => `    <string>${xmlEscape(arg)}</string>`).join('\n')}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(spec.logPath)}</string>
</dict>
</plist>
`;
    return { path, content };
  }
  const content = `[Unit]
Description=Obelisk Cloud session history sync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${Object.entries(spec.env).map(([key, value]) => `Environment=${systemdQuote(`${key}=${value}`)}`).join('\n')}
ExecStart=${args.map(systemdQuote).join(' ')}
Restart=always
RestartSec=30
Nice=10

[Install]
WantedBy=${manager.scope === 'system' ? 'multi-user.target' : 'default.target'}
`;
  return { path, content };
}

const realPath = (path: string) => {
  try { return realpathSync(path); } catch { return null; }
};

/**
 * A path to this Node that survives an upgrade. Homebrew and version managers
 * run Node from a versioned directory (for example `Cellar/node/26.1.0/bin`)
 * behind a stable link on PATH. A service that names the versioned path breaks
 * at the next upgrade, so this returns the first PATH entry that links to the
 * running Node, or the running path when none does.
 */
export function stableNodePath(execPath: string, path: string): string {
  const target = realPath(execPath);
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'node');
    if (target !== null && realPath(candidate) === target) return candidate;
  }
  return execPath;
}

/** The command line of this very `obc`, so the service runs the same install. */
export function currentCommand(path = process.env['PATH'] ?? ''): string[] {
  const self = fileURLToPath(import.meta.url);
  return [stableNodePath(process.execPath, path), '--disable-warning=ExperimentalWarning', join(dirname(self), `cli${extname(self)}`)];
}

const run = (file: string, args: string[]) => execFileSync(file, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });

const succeeds = (file: string, args: string[]) => {
  try { run(file, args); return true; } catch { return false; }
};

const systemctl = (scope: 'system' | 'user', ...args: string[]) => (scope === 'user' ? ['--user', ...args] : args);

const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;

const LAUNCHD_UNLOAD_TIMEOUT_MS = 10_000;
const LAUNCHD_UNLOAD_POLL_MS = 200;

/**
 * Removes the job and waits until launchd has let it go. `bootout` returns
 * while the job is still being torn down, and a `bootstrap` in that window
 * fails with "5: Input/output error", so a reinstall over a loaded job failed.
 */
function bootoutAndWait(): void {
  const target = `${launchdDomain()}/${LAUNCHD_LABEL}`;
  // bootout fails when the job is not loaded; that is the first install.
  succeeds('launchctl', ['bootout', target]);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let waited = 0; waited < LAUNCHD_UNLOAD_TIMEOUT_MS; waited += LAUNCHD_UNLOAD_POLL_MS) {
    if (!succeeds('launchctl', ['print', target])) return;
    Atomics.wait(wait, 0, 0, LAUNCHD_UNLOAD_POLL_MS);
  }
  throw new Error(`launchd still holds ${LAUNCHD_LABEL} ${LAUNCHD_UNLOAD_TIMEOUT_MS / 1000} s after bootout; run \`obc service install\` again`);
}

/**
 * Installs `obc watch` as a service that starts at boot or login and restarts
 * when it exits. Installing again rewrites the file and restarts the service,
 * so it also picks up a new `obc` install path or interval.
 */
export function installService(manager: ServiceManager, spec: ServiceSpec, home = homedir()): ServiceFile {
  const file = renderServiceFile(manager, spec, home);
  mkdirSync(dirname(file.path), { recursive: true });
  mkdirSync(dirname(spec.logPath), { recursive: true });
  if (manager.kind === 'launchd') {
    bootoutAndWait();
    writeFileSync(file.path, file.content);
    run('launchctl', ['bootstrap', launchdDomain(), file.path]);
    return file;
  }
  writeFileSync(file.path, file.content);
  run('systemctl', systemctl(manager.scope, 'daemon-reload'));
  run('systemctl', systemctl(manager.scope, 'enable', `${SERVICE_NAME}.service`));
  run('systemctl', systemctl(manager.scope, 'restart', `${SERVICE_NAME}.service`));
  return file;
}

export function uninstallService(manager: ServiceManager, home = homedir()): boolean {
  const path = serviceFilePath(manager, home);
  if (!existsSync(path)) return false;
  if (manager.kind === 'launchd') bootoutAndWait();
  else succeeds('systemctl', systemctl(manager.scope, 'disable', '--now', `${SERVICE_NAME}.service`));
  unlinkSync(path);
  if (manager.kind === 'systemd') succeeds('systemctl', systemctl(manager.scope, 'daemon-reload'));
  return true;
}

/**
 * Whether `launchctl print` output shows a live process. The command also
 * succeeds for a loaded job that failed to start or keeps exiting, so its exit
 * code says nothing about the process. The job's own state line is indented
 * by one tab; deeper lines describe its endpoints.
 */
export const launchdJobRunning = (printOutput: string) => /^\tstate = running$/m.test(printOutput);

function launchdRunning(): boolean {
  try {
    return launchdJobRunning(run('launchctl', ['print', `${launchdDomain()}/${LAUNCHD_LABEL}`]));
  } catch {
    return false;
  }
}

export function serviceStatus(manager: ServiceManager, home = homedir()): ServiceStatus {
  const path = serviceFilePath(manager, home);
  const installed = existsSync(path);
  const running = installed && (manager.kind === 'launchd'
    ? launchdRunning()
    : succeeds('systemctl', systemctl(manager.scope, 'is-active', '--quiet', `${SERVICE_NAME}.service`)));
  return { installed, running, path, manager };
}
