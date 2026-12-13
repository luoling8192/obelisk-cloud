#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { appendFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { randomUUID } from 'node:crypto';

import { keyCheck, newKey, unwrapFromTransfer, wrapForSelf, wrapForTransfer } from '../protocol/crypto.ts';
import { createApi, login, register } from './api.ts';
import { defaultContext, loadConfig, loadState, mirrorRoot, requireLogin, saveConfig, saveState } from './context.ts';
import { distillForComitree, pushDistilledBundle, writeDistilledOutput } from './distill.ts';
import { accountKeyOf, spaceKeyOf } from './keys.ts';
import { tryLock } from './lock.ts';
import type { Config } from './context.ts';
import { MIN_OBELISK_VERSION, mirrorRoots, obeliskVersion, versionAtLeast } from './obelisk.ts';
import { installShim, shimInstalled, uninstallShim } from './shim.ts';
import { describeSource, listSources } from './sources.ts';
import { runSync } from './sync.ts';

const USAGE = `obc: sync Obelisk session history across machines and teams

Account
  obc register --server <url> --name <you> [--secret <registration secret>]
  obc login --server <url> --code <code>      sign in another machine
  obc login-code                              print a code for another machine (valid 10 minutes)
  obc status

Sync
  obc sync [--quick] [--background]           upload new history, download everyone else's
  obc watch [--interval <seconds>]            sync in a loop (default 60)
  obc hook install | uninstall                sync automatically before every \`obelisk\` call

Panel and AI view
  obc ui [--port <n>] [--host <addr>]         browse every machine's sessions in a local web page (default 127.0.0.1:7787)
  obc ai list                                 which sources AI agents can read through Obelisk
  obc ai show | hide <source>                 show a source to AI agents, or hide it (the panel does the same)

Teams
  obc team create <name>
  obc team invite <team>                      print a one-time invite code (valid 7 days)
  obc team join <code>
  obc team list
  obc share add <project dir> --team <team>   share that project's sessions with a team
  obc share remove <project dir> --team <team>
  obc share list
  obc exclude add | remove <project dir>      keep a project's sessions on this machine only
  obc purge [--team <team>]                   delete what your account uploaded to a space; the next sync uploads it again

Comitree Discover feed (client-side E2EE distillation)
  obc distill [--team <team>] [--include-personal] [--dry-run] [--reset] [--out <file.json|file.js>] [--endpoint <url>] [--token <token>]
  obc comitree set --endpoint <url> [--token <token>] [--team <team>] [--include-personal]
  obc comitree status | unset

Everything is encrypted on this machine before upload. The server stores ciphertext and never holds a key.
Login and invite codes carry the key; share them only with the machine or person they are for.
`;

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | true> } {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith('--')) { positional.push(arg); continue; }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[arg.slice(2)] = next; i++; } else flags[arg.slice(2)] = true;
  }
  return { positional, flags };
}

const text = (flags: Record<string, string | true>, name: string): string => {
  const value = flags[name];
  if (typeof value !== 'string') throw new Error(`--${name} <value> is required`);
  return value;
};

/** The hook runs with its output discarded, so it leaves one line per run here. */
function logHook(cloudHome: string, message: string): void {
  const path = join(cloudHome, 'hook.log');
  try {
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 256 * 1024) writeFileSync(path, '');
    appendFileSync(path, `${new Date().toISOString()} ${message}\n`);
  } catch { /* a log must not break a search */ }
}

function splitCode(value: string): [string, string] {
  const at = value.trim().indexOf('-');
  if (at < 1 || at === value.trim().length - 1) throw new Error('the code must be the whole text that was printed, including the part after the dash');
  return [value.trim().slice(0, at).toUpperCase(), value.trim().slice(at + 1).toUpperCase()];
}

const megabytes = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function projectDir(value: string | undefined): string {
  if (!value) throw new Error('a project directory is required');
  const absolute = resolve(value);
  try { return realpathSync(absolute); } catch { return absolute; }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'hook-run') {
    // What the installed hook runs in place of `obelisk` (see shim.ts). Nothing here may stop Obelisk from running.
    const [real, ...args] = rest;
    if (!real) throw new Error('usage: obc hook-run <obelisk> [args...]');
    const { runObelisk } = await import('./aiview.ts');
    process.exitCode = runObelisk(defaultContext(), real, args);
    return;
  }
  const { positional, flags } = parseArgs(rest);
  const ctx = defaultContext();
  const config = loadConfig(ctx);
  const api = () => { requireLogin(config); return createApi(config.server, config.token); };
  const findTeam = async (name: string) => {
    const teams = (await api().me()).spaces.filter((space) => space.kind === 'team');
    const matches = teams.filter((team) => team.id === name || team.name === name);
    if (matches.length !== 1) {
      throw new Error(matches.length === 0
        ? `no team named "${name}"; yours are: ${teams.map((team) => team.name).join(', ') || '(none)'}`
        : `several teams are named "${name}"; pass the team id instead: ${matches.map((team) => team.id).join(', ')}`);
    }
    return matches[0]!;
  };

  switch (command) {
    case 'register':
    case 'login': {
      const server = text(flags, 'server').replace(/\/+$/, '');
      const identity = { hostId: config.hostId, hostName: typeof flags['host-name'] === 'string' ? flags['host-name'] : config.hostName };
      let auth;
      let accountKey: Buffer;
      if (command === 'register') {
        accountKey = newKey();
        auth = await register(server, {
          ...identity, name: text(flags, 'name'), keyCheck: keyCheck(accountKey),
          ...(typeof flags['secret'] === 'string' ? { secret: flags['secret'] } : {}),
        });
      } else {
        // <code>-<secret>: the server checks the code; the secret opens the account key and is never sent.
        const [code, secret] = splitCode(text(flags, 'code'));
        auth = await login(server, { ...identity, code });
        if (!auth.wrappedKey) throw new Error('the server returned no encryption key for this code; make a new one with `obc login-code`');
        accountKey = unwrapFromTransfer(secret, auth.wrappedKey, 'login');
        if (auth.keyCheck !== keyCheck(accountKey)) throw new Error('the key in this code does not belong to the account');
      }
      saveConfig(ctx, {
        ...config, ...identity, server, token: auth.token, user: auth.user, personalSpaceId: auth.personalSpaceId,
        accountKey: accountKey.toString('base64'),
      });
      console.log(`Signed in as ${auth.user.name} on ${identity.hostName}. Run \`obc sync\` to upload this machine's history.`);
      return;
    }
    case 'login-code': {
      const { secret, wrapped } = wrapForTransfer(accountKeyOf(config), 'login');
      const { code, expiresInSeconds } = await api().loginCode(wrapped);
      const full = `${code}-${secret}`;
      console.log(`${full}\nOn the other machine: obc login --server ${config.server} --code ${full}   (valid ${expiresInSeconds / 60} minutes)\nThis code carries your encryption key. Give it to your own machine only.`);
      return;
    }
    case 'status': {
      requireLogin(config);
      const me = await api().me();
      const state = loadState(ctx);
      const version = obeliskVersion();
      console.log(`Server    ${config.server}`);
      console.log(`Account   ${me.user.name} on ${me.host.name}`);
      console.log(`Encrypted ${!config.accountKey ? 'no key on this machine yet; the next `obc sync` sets it up'
        : me.user.keyCheck === keyCheck(accountKeyOf(config)) ? 'end to end; the server holds ciphertext only'
        : 'KEY MISMATCH: sign in again with `obc login`'}`);
      for (const space of me.spaces) {
        const who = space.kind === 'team' ? ` (${space.members.map((m) => m.userName).join(', ')})` : '';
        const uploaded = Object.keys(state.uploads[space.id] ?? {}).length;
        const mirrored = Object.keys(state.pulls[space.id]?.streams ?? {}).length;
        console.log(`Space     ${space.kind === 'team' ? `team ${space.name}` : 'personal'}${who}: ${uploaded} files uploaded, ${mirrored} files mirrored`);
      }
      for (const share of config.shares) {
        console.log(`Shared    ${share.project} -> ${me.spaces.find((space) => space.id === share.spaceId)?.name ?? `${share.spaceId} (no longer a member)`}`);
      }
      for (const dir of config.excludes) console.log(`Excluded  ${dir}`);
      console.log(`Mirror    ${mirrorRoot(ctx)} (${mirrorRoots(ctx, 'claude').length + mirrorRoots(ctx, 'codex').length} roots listed for Obelisk)`);
      for (const source of listSources(ctx, config, state).filter((s) => s.kind === 'mirror')) {
        console.log(`Source    ${source.ai ? 'shown to AI ' : 'hidden from AI'}  ${describeSource(source)}  (${source.id})`);
      }
      console.log(`Hook      ${shimInstalled(config) ? `installed at ${config.shim!.path}` : 'not installed (run `obc hook install` to sync before every obelisk call)'}`);
      if (version === null) console.log('Obelisk   not found on PATH');
      else if (!versionAtLeast(version, MIN_OBELISK_VERSION)) {
        console.log(`Obelisk   ${version} is too old to read mirrored history; run \`npm install --global @obelisk-apps/cli@latest\` (needs ${MIN_OBELISK_VERSION}+)`);
      } else console.log(`Obelisk   ${version}`);
      return;
    }
    case 'sync': {
      const quick = flags['quick'] === true;
      let result;
      try {
        result = await runSync(ctx, { quick });
      } catch (error) {
        if (quick) logHook(ctx.cloudHome, `failed: ${error instanceof Error ? error.message : String(error)}`);
        throw error;
      }
      if (quick) {
        logHook(ctx.cloudHome, result.skipped ?? `downloaded ${result.pulled?.chunks ?? 0} chunks${result.pulled?.complete === false ? ' (ran out of time)' : ''}`);
      }
      if (flags['background'] === true && !result.skipped) {
        // The full sync, uploads included, must not hold up the caller.
        spawn(process.execPath, [fileURLToPath(import.meta.url), 'sync'], { detached: true, stdio: 'ignore' }).unref();
      }
      if (result.skipped) { console.log(result.skipped === 'busy' ? 'Another sync is running.' : 'Synced a moment ago.'); return; }
      if (result.pushed) console.log(`Uploaded   ${megabytes(result.pushed.bytes)} from ${result.pushed.files} files`);
      if (result.pulled) {
        console.log(`Downloaded ${megabytes(result.pulled.bytes)} in ${result.pulled.chunks} chunks${result.pulled.complete ? '' : ' (more to come on the next sync)'}`);
      }
      if (result.settingsChanged) console.log('Obelisk settings now list the mirrored history shown to AI.');
      if (result.hiddenRoots) {
        const { afterSync } = await import('./aiview.ts');
        afterSync(ctx, result.hiddenRoots);
        if (!quick) console.log('Obelisk is rebuilding its index in the background to drop history hidden from AI.');
      }
      for (const name of result.missingKeys ?? []) console.log(`Skipped team ${name}: this machine has no key for it. Ask its owner for a new invite.`);
      return;
    }
    case 'ui': {
      const { startPanel } = await import('./ui.ts');
      const host = typeof flags['host'] === 'string' ? flags['host'] : '127.0.0.1';
      const port = Number(flags['port'] ?? 7787);
      const panel = await startPanel(ctx, { host, port });
      console.log(`Panel: ${panel.url}\nThe link carries an access token; anyone with it can read every session this machine holds.${host === '127.0.0.1' ? '' : '\nListening beyond loopback: keep the link private.'}\nPress Ctrl+C to stop.`);
      return new Promise(() => {});
    }
    case 'ai': {
      const { setAiVisible } = await import('./aiview.ts');
      const [action, value] = positional;
      if (action === 'list' || action === undefined) {
        for (const source of listSources(ctx, config, loadState(ctx))) {
          console.log(`${source.ai ? 'shown ' : 'hidden'}  ${source.id.padEnd(48)}  ${describeSource(source)}`);
        }
        return;
      }
      if ((action !== 'show' && action !== 'hide') || !value) throw new Error('usage: obc ai list | show <source> | hide <source>');
      const result = setAiVisible(ctx, value, action === 'show');
      console.log(`${action === 'show' ? 'AI agents can now read' : 'AI agents can no longer read'} ${describeSource(result.source)}.${result.rebuilding ? ' Obelisk is rebuilding its index in the background to drop it.' : ''}`);
      return;
    }
    case 'watch': {
      const interval = Math.max(5, Number(flags['interval'] ?? 60)) * 1000;
      for (;;) {
        try {
          const result = await runSync(ctx);
          if (result.hiddenRoots) (await import('./aiview.ts')).afterSync(ctx, result.hiddenRoots);
          const up = result.pushed?.bytes ?? 0;
          const down = result.pulled?.bytes ?? 0;
          if (up > 0 || down > 0) console.log(`${new Date().toISOString()} uploaded ${megabytes(up)}, downloaded ${megabytes(down)}`);
        } catch (error) {
          console.error(`${new Date().toISOString()} sync failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        await new Promise((done) => setTimeout(done, interval));
      }
    }
    case 'hook': {
      if (positional[0] === 'install') {
        requireLogin(config);
        const next = installShim(config, typeof flags['path'] === 'string' ? flags['path'] : undefined);
        saveConfig(ctx, next);
        console.log(`Installed at ${next.shim!.path}. Every obelisk call now syncs first.`);
      } else if (positional[0] === 'uninstall') {
        saveConfig(ctx, uninstallShim(config));
        console.log('Removed. The obelisk command is back to the original.');
      } else throw new Error('usage: obc hook install | uninstall');
      return;
    }
    case 'team': {
      const [action, value] = positional;
      if (action === 'create') {
        const id = randomUUID();
        const team = await api().createTeam({ id, name: value ?? '', wrappedKey: wrapForSelf(accountKeyOf(config), id, newKey()) });
        console.log(`Created team ${team.name}. Invite someone with \`obc team invite ${team.name}\`.`);
      } else if (action === 'invite') {
        const team = await findTeam(value ?? '');
        const teamKey = spaceKeyOf(accountKeyOf(config), team);
        if (!teamKey) throw new Error(`this machine does not hold the key of team ${team.name}`);
        const { secret, wrapped } = wrapForTransfer(teamKey, 'invite');
        const { code } = await api().invite(team.id, wrapped);
        console.log(`${code}-${secret}\nThey run: obc team join ${code}-${secret}   (one use, valid 7 days)\nThis code carries the team's encryption key. Send it over a channel you trust.`);
      } else if (action === 'join') {
        const [code, secret] = splitCode(value ?? '');
        const accountKey = accountKeyOf(config);
        const team = await api().joinTeam(code);
        if (!team.wrappedKey) throw new Error('the invite carried no encryption key; ask for a new one');
        await api().setMyKey(team.id, wrapForSelf(accountKey, team.id, unwrapFromTransfer(secret, team.wrappedKey, 'invite')));
        console.log(`Joined team ${team.name}. Run \`obc sync\` to download what the team shares.`);
      } else if (action === 'list') {
        for (const space of (await api().me()).spaces.filter((s) => s.kind === 'team')) {
          console.log(`${space.name}  ${space.id}  ${space.members.map((m) => `${m.userName}${m.role === 'owner' ? ' (owner)' : ''}`).join(', ')}`);
        }
      } else throw new Error('usage: obc team create <name> | invite <team> | join <code> | list');
      return;
    }
    case 'share': {
      const [action, value] = positional;
      if (action === 'list') {
        const spaces = (await api().me()).spaces;
        for (const share of config.shares) console.log(`${share.project} -> ${spaces.find((s) => s.id === share.spaceId)?.name ?? share.spaceId}`);
        return;
      }
      if (action !== 'add' && action !== 'remove') throw new Error('usage: obc share add | remove <project dir> --team <team> | list');
      const project = projectDir(value);
      const team = await findTeam(text(flags, 'team'));
      const others = config.shares.filter((share) => !(share.project === project && share.spaceId === team.id));
      const next: Config = { ...config, shares: action === 'add' ? [...others, { project, spaceId: team.id }] : others };
      saveConfig(ctx, next);
      console.log(action === 'add'
        ? `Sessions recorded in ${project} (and below) will be shared with team ${team.name} on the next sync.`
        : `Stopped sharing ${project} with team ${team.name}. History already uploaded stays with the team.`);
      return;
    }
    case 'purge': {
      requireLogin(config);
      const space = typeof flags['team'] === 'string' ? await findTeam(flags['team']) : { id: config.personalSpaceId, name: 'personal' };
      // A sync that is running would write its own bookkeeping back afterwards and
      // leave this machine believing that files the server just deleted are uploaded.
      const release = tryLock(join(ctx.cloudHome, 'sync.lock'));
      if (!release) throw new Error('a sync is running on this machine; try again in a moment');
      let removed;
      try {
        removed = await api().purge(space.id);
        const state = loadState(ctx);
        delete state.uploads[space.id];
        saveState(ctx, state);
      } finally {
        release();
      }
      console.log(`Deleted ${removed.streams} files (${removed.chunks} chunks) of yours from ${space.name}. The next \`obc sync\` uploads this machine's history again.`);
      return;
    }
    case 'distill': {
      const state = loadState(ctx);
      const dryRun = flags['dry-run'] === true;
      const reset = flags['reset'] === true;
      const includePersonal = flags['include-personal'] === true || config.comitree?.includePersonal === true;
      const team = typeof flags['team'] === 'string' ? flags['team'] : config.comitree?.team;
      const outPath = typeof flags['out'] === 'string' ? resolve(flags['out']) : null;
      const endpoint = typeof flags['endpoint'] === 'string' ? flags['endpoint'] : config.comitree?.endpoint;
      const token = typeof flags['token'] === 'string' ? flags['token'] : config.comitree?.token;
      const result = await distillForComitree(ctx, config, state, {
        ...(team ? { team } : {}),
        includePersonal,
        dryRun,
        reset,
      });
      if (outPath) {
        writeDistilledOutput(outPath, result.bundle);
        console.log(`Wrote ${result.emitted} distilled event(s) (${result.skippedUnchanged} unchanged skipped) to ${outPath}.`);
      }
      if (endpoint && !dryRun && result.emitted > 0) {
        const pushed = await pushDistilledBundle(endpoint, result.bundle, token);
        console.log(`Pushed ${pushed.accepted} distilled event(s) to ${endpoint} (HTTP ${pushed.status}).`);
      } else if (!outPath) {
        console.log(
          `Distilled ${result.emitted} event(s) from ${result.scannedSources} source(s) / ${result.scannedSessions} session(s) (${result.skippedUnchanged} unchanged skipped)${dryRun ? ' [dry-run]' : ''}.`,
        );
      }
      return;
    }
    case 'comitree': {
      const [action] = positional;
      if (action === 'set') {
        const endpoint = text(flags, 'endpoint').replace(/\/+$/, '');
        const token = typeof flags['token'] === 'string' ? flags['token'] : config.comitree?.token;
        const team = typeof flags['team'] === 'string' ? flags['team'] : undefined;
        const includePersonal = flags['include-personal'] === true;
        saveConfig(ctx, {
          ...config,
          comitree: { endpoint, ...(token ? { token } : {}), ...(team ? { team } : {}), ...(includePersonal ? { includePersonal: true } : {}) },
        });
        console.log(`Configured Comitree feed push -> ${endpoint} (${team ? `team ${team}` : includePersonal ? 'team + personal' : 'team spaces only'}).`);
        return;
      }
      if (action === 'unset') {
        const next = { ...config };
        delete next.comitree;
        saveConfig(ctx, next);
        console.log('Cleared Comitree feed push configuration.');
        return;
      }
      if (action === 'status' || !action) {
        if (!config.comitree) {
          console.log('Comitree feed push is not configured. Run `obc comitree set --endpoint <url>` to enable.');
        } else {
          console.log(`Endpoint  ${config.comitree.endpoint}`);
          console.log(`Scope     ${config.comitree.team ? `team ${config.comitree.team}` : config.comitree.includePersonal ? 'team + personal' : 'team spaces only'}`);
          console.log(`Token     ${config.comitree.token ? 'configured' : '(none)'}`);
        }
        return;
      }
      throw new Error('usage: obc comitree set --endpoint <url> [--token <token>] [--team <team>] | status | unset');
    }
    case 'exclude': {
      const [action, value] = positional;
      if (action !== 'add' && action !== 'remove') throw new Error('usage: obc exclude add | remove <project dir>');
      const project = projectDir(value);
      const others = config.excludes.filter((dir) => dir !== project);
      saveConfig(ctx, { ...config, excludes: action === 'add' ? [...others, project] : others });
      console.log(action === 'add'
        ? `Sessions recorded in ${project} (and below) stay on this machine. History already uploaded is not removed.`
        : `${project} is synced again.`);
      return;
    }
    default:
      process.stdout.write(USAGE);
      if (command !== undefined && command !== 'help' && command !== '--help') process.exitCode = 1;
  }
}

main().catch((error: unknown) => {
  console.error(`obc: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
