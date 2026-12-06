import { keyCheck, newKey, personalSpaceKey, spaceCipher, unwrapForSelf } from '../protocol/crypto.ts';
import type { SpaceCipher } from '../protocol/crypto.ts';
import type { MeResponse, SpaceInfo } from '../protocol/types.ts';
import type { Api } from './api.ts';
import type { Config, Context } from './context.ts';
import { saveConfig } from './context.ts';

export const accountKeyOf = (config: Config): Buffer => {
  if (!config.accountKey) throw new Error('this machine has no encryption key; run `obc sync` once, or sign in again with `obc login`');
  return Buffer.from(config.accountKey, 'base64');
};

/**
 * Makes sure this machine holds the account's key and that it is the right one.
 * An account made before encryption existed gets its key from the first machine that syncs.
 */
export async function ensureAccountKey(ctx: Context, config: Config, me: MeResponse, api: Api): Promise<Buffer> {
  if (!config.accountKey) {
    if (me.user.keyCheck !== null) {
      throw new Error('this account already has an encryption key on another machine; run `obc login-code` there and `obc login` here');
    }
    const key = newKey();
    await api.setKeyCheck(keyCheck(key));
    config.accountKey = key.toString('base64');
    saveConfig(ctx, config);
    return key;
  }
  const key = accountKeyOf(config);
  if (me.user.keyCheck !== keyCheck(key)) {
    throw new Error('the encryption key on this machine does not belong to this account; sign in again with `obc login`');
  }
  return key;
}

export function spaceKeyOf(accountKey: Uint8Array, space: Pick<SpaceInfo, 'id' | 'kind' | 'wrappedKey'>): Buffer | null {
  if (space.kind === 'personal') return personalSpaceKey(accountKey, space.id);
  return space.wrappedKey ? unwrapForSelf(accountKey, space.id, space.wrappedKey) : null;
}

/** One cipher per space this machine can read. A team whose key is missing is left out and named in `missing`. */
export function ciphersFor(accountKey: Uint8Array, spaces: SpaceInfo[]): { ciphers: Map<string, SpaceCipher>; missing: string[] } {
  const ciphers = new Map<string, SpaceCipher>();
  const missing: string[] = [];
  for (const space of spaces) {
    const key = spaceKeyOf(accountKey, space);
    if (key) ciphers.set(space.id, spaceCipher(key));
    else missing.push(space.name);
  }
  return { ciphers, missing };
}
