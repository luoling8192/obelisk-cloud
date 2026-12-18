import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import type { Config } from '../src/client/context.ts';
import { detectManager, LAUNCHD_LABEL, launchdJobRunning, renderServiceFile, stableNodePath } from '../src/client/service.ts';
import type { ServiceSpec } from '../src/client/service.ts';
import { installShim, shimBypassedBy } from '../src/client/shim.ts';

const tmp = mkdtempSync(join(tmpdir(), 'obc-service-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const spec: ServiceSpec = {
  command: ['/opt/node dir/bin/node', '/opt/obc/cli.js'],
  intervalSeconds: 90,
  env: { HOME: '/home/user', PATH: '/usr/bin:/bin', OBC_HOME: '/home/user/a "quoted" & <dir>' },
  logPath: '/home/user/.obelisk/cloud/watch.log',
};

test('detectManager picks launchd on macOS and a systemd scope by user on Linux', () => {
  assert.deepEqual(detectManager('darwin', 501), { kind: 'launchd' });
  assert.deepEqual(detectManager('linux', 0), { kind: 'systemd', scope: 'system' });
  assert.deepEqual(detectManager('linux', 1000), { kind: 'systemd', scope: 'user' });
  assert.equal(detectManager('win32', 0), null);
});

test('a system systemd unit quotes every argument and starts with the machine', () => {
  const file = renderServiceFile({ kind: 'systemd', scope: 'system' }, spec, '/home/user');
  assert.equal(file.path, '/etc/systemd/system/obelisk-cloud-watch.service');
  assert.match(file.content, /^ExecStart="\/opt\/node dir\/bin\/node" "\/opt\/obc\/cli\.js" "watch" "--interval" "90"$/m);
  assert.match(file.content, /^Environment="OBC_HOME=\/home\/user\/a \\"quoted\\" & <dir>"$/m);
  assert.match(file.content, /^Restart=always$/m);
  assert.match(file.content, /^WantedBy=multi-user\.target$/m);
});

test('a user systemd unit lives in the home directory and starts with the login session', () => {
  const file = renderServiceFile({ kind: 'systemd', scope: 'user' }, spec, '/home/user');
  assert.equal(file.path, '/home/user/.config/systemd/user/obelisk-cloud-watch.service');
  assert.match(file.content, /^WantedBy=default\.target$/m);
});

test('a launchd agent escapes XML and keeps the job alive', () => {
  const file = renderServiceFile({ kind: 'launchd' }, spec, '/Users/user');
  assert.equal(file.path, `/Users/user/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
  assert.ok(file.content.includes('<string>/opt/node dir/bin/node</string>\n    <string>/opt/obc/cli.js</string>\n    <string>watch</string>\n    <string>--interval</string>\n    <string>90</string>'));
  assert.ok(file.content.includes('<string>/home/user/a &quot;quoted&quot; &amp; &lt;dir&gt;</string>'));
  assert.ok(file.content.includes('<key>KeepAlive</key>\n  <true/>'));
  assert.ok(file.content.includes('<key>StandardOutPath</key>\n  <string>/home/user/.obelisk/cloud/watch.log</string>'));
});

test('shimBypassedBy names the obelisk that a PATH runs before the hook', () => {
  // The layout of an agent runtime: the hook sits in ~/.local/bin, and the Node bin directory comes first on PATH.
  const nodeBin = join(tmp, 'node', 'bin');
  const localBin = join(tmp, 'local', 'bin');
  mkdirSync(nodeBin, { recursive: true });
  mkdirSync(localBin, { recursive: true });
  const real = join(tmp, 'obelisk.js');
  writeFileSync(real, '#!/bin/sh\n');
  chmodSync(real, 0o755);
  symlinkSync(real, join(nodeBin, 'obelisk'));
  symlinkSync(join(nodeBin, 'obelisk'), join(localBin, 'obelisk'));

  const base: Config = { hostId: 'h', hostName: 'host', shares: [], excludes: [] };
  const config = installShim(base, join(localBin, 'obelisk'));

  assert.equal(shimBypassedBy(config, `${localBin}:${nodeBin}:/usr/bin:/bin`), null);
  assert.equal(shimBypassedBy(config, `${nodeBin}:${localBin}:/usr/bin:/bin`), join(nodeBin, 'obelisk'));
  assert.equal(shimBypassedBy(base, `${nodeBin}:/usr/bin:/bin`), null);
});

test('stableNodePath prefers the PATH link over the versioned install directory', () => {
  // Homebrew layout: bin/node links to Cellar/node/<version>/bin/node, and the process runs the Cellar path.
  const versioned = join(tmp, 'Cellar', 'node', '26.1.0', 'bin');
  const stable = join(tmp, 'brew', 'bin');
  const other = join(tmp, 'other', 'bin');
  mkdirSync(versioned, { recursive: true });
  mkdirSync(stable, { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(versioned, 'node'), '');
  writeFileSync(join(other, 'node'), '');
  symlinkSync(join(versioned, 'node'), join(stable, 'node'));

  assert.equal(stableNodePath(join(versioned, 'node'), `${other}:${stable}:/usr/bin`), join(stable, 'node'));
  assert.equal(stableNodePath(join(versioned, 'node'), `${other}:/usr/bin`), join(versioned, 'node'));
});

test('launchdJobRunning reads the job state, not the endpoint states', () => {
  const job = (state: string) => `gui/501/dev.obelisk-cloud.watch = {
\tactive count = 0
\tstate = ${state}
\tlast exit code = 1
\tendpoints = {
\t\t"dev.obelisk-cloud.watch" = {
\t\t\tstate = active
\t\t}
\t}
}
`;
  assert.equal(launchdJobRunning(job('running')), true);
  assert.equal(launchdJobRunning(job('not running')), false);
  assert.equal(launchdJobRunning(job('spawn scheduled')), false);
});
