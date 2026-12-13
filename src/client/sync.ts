import { join } from 'node:path';

import { createApi } from './api.ts';
import type { Context } from './context.ts';
import { loadConfig, loadState, requireLogin, saveState } from './context.ts';
import { distillForComitree, pushDistilledBundle } from './distill.ts';
import { ciphersFor, ensureAccountKey } from './keys.ts';
import { tryLock } from './lock.ts';
import { registerMirrorRoots } from './obelisk.ts';
import { pullAll } from './pull.ts';
import type { PullSummary } from './pull.ts';
import { pushAll } from './push.ts';
import type { PushSummary } from './push.ts';

export interface SyncResult {
  skipped?: 'busy' | 'recent';
  pushed?: PushSummary;
  pulled?: PullSummary;
  settingsChanged?: boolean;
  /** Teams whose key this machine does not hold; they are skipped. */
  missingKeys?: string[];
  /** Mirror roots no longer shown to AI; Obelisk drops them on its next full build. */
  hiddenRoots?: string[];
  /** Incremental team-space events distilled and pushed to Comitree after full sync. */
  distilled?: { emitted: number; pushed: number; error?: string };
}

const QUICK_THROTTLE_MS = 15_000;
const QUICK_BUDGET_MS = 3_000;

/**
 * Full sync uploads this machine's new history and downloads everyone else's.
 * Quick sync only downloads, within a short time budget, so it can run in
 * front of every `obelisk` call; the caller starts a full sync in the background.
 */
export async function runSync(ctx: Context, { quick = false }: { quick?: boolean } = {}): Promise<SyncResult> {
  const config = loadConfig(ctx);
  requireLogin(config);
  const release = tryLock(join(ctx.cloudHome, 'sync.lock'));
  if (!release) return { skipped: 'busy' };
  try {
    const state = loadState(ctx);
    if (quick && Date.now() - (state.lastQuickSyncMs ?? 0) < QUICK_THROTTLE_MS) return { skipped: 'recent' };
    const api = createApi(config.server, config.token);
    const signal = quick ? AbortSignal.timeout(QUICK_BUDGET_MS) : undefined;
    const result: SyncResult = {};
    let me;
    try {
      me = await api.me();
    } catch (error) {
      if (quick) return { pulled: { chunks: 0, bytes: 0, spaces: 0, complete: false } };
      throw error;
    }
    const spaces = me.spaces;
    const { ciphers, missing } = ciphersFor(await ensureAccountKey(ctx, config, me, api), spaces);
    if (missing.length > 0) result.missingKeys = missing;
    if (!quick) {
      // A share that points at a team the user has left would be refused by the server.
      const member = new Set(spaces.map((space) => space.id));
      const live = { ...config, shares: config.shares.filter((share) => member.has(share.spaceId)) };
      result.pushed = await pushAll(ctx, live, state, api, ciphers);
    }
    result.pulled = await pullAll(ctx, state, api, spaces, ciphers, signal);
    saveState(ctx, state);
    const registered = registerMirrorRoots(ctx);
    result.settingsChanged = registered.changed;
    if (registered.removed.length > 0) result.hiddenRoots = registered.removed;
    if (!quick && config.comitree?.endpoint) {
      try {
        const distilled = await distillForComitree(ctx, config, state, {
          ...(config.comitree.team ? { team: config.comitree.team } : {}),
          ...(config.comitree.includePersonal ? { includePersonal: true } : {}),
        });
        if (distilled.emitted > 0) {
          const pushed = await pushDistilledBundle(config.comitree.endpoint, distilled.bundle, config.comitree.token);
          result.distilled = { emitted: distilled.emitted, pushed: pushed.accepted };
        } else {
          result.distilled = { emitted: 0, pushed: 0 };
        }
      } catch (error) {
        result.distilled = { emitted: 0, pushed: 0, error: error instanceof Error ? error.message : String(error) };
      }
    }
    state.lastQuickSyncMs = Date.now();
    saveState(ctx, state);
    return result;
  } finally {
    release();
  }
}
