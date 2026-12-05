// End-to-end encryption. Everything here runs on clients; the server only
// stores what these functions produce and never holds a key.
//
// Keys:
//   account key   32 random bytes made on the first machine of an account.
//   space key     personal space: derived from the account key.
//                 team space: 32 random bytes made by the team's creator.
// A space key encrypts chunk bodies and file paths of that space. Keys travel
// between machines and people only wrapped under a secret the server never sees.

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from 'node:crypto';

export const ENC = 'aes-256-gcm';
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const BASE32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const derive = (key: Uint8Array, info: string): Buffer => Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), `obc/v2/${info}`, 32));

/** nonce | ciphertext | tag */
export function seal(key: Uint8Array, plaintext: Uint8Array, aad: string): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ENC, key, nonce);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  return Buffer.concat([nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
}

/** Throws when the key is wrong or the data or `aad` was changed. */
export function open(key: Uint8Array, sealed: Uint8Array, aad: string): Buffer {
  if (sealed.byteLength < NONCE_BYTES + TAG_BYTES) throw new Error('encrypted data is too short');
  const data = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const decipher = createDecipheriv(ENC, key, data.subarray(0, NONCE_BYTES));
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(data.subarray(data.byteLength - TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(data.subarray(NONCE_BYTES, data.byteLength - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new Error('decryption failed: wrong key or altered data');
  }
}

export const newKey = (): Buffer => randomBytes(32);

/** Lets a client tell that it holds the account's key without revealing the key. */
export const keyCheck = (accountKey: Uint8Array): string =>
  createHmac('sha256', derive(accountKey, 'check')).update('check').digest('hex').slice(0, 32);

export const personalSpaceKey = (accountKey: Uint8Array, spaceId: string): Buffer => derive(accountKey, `space/${spaceId}`);

/** A team key as stored on the server for one member: readable with that member's account key only. */
export const wrapForSelf = (accountKey: Uint8Array, spaceId: string, spaceKey: Uint8Array): string =>
  seal(derive(accountKey, 'wrap'), spaceKey, `team/${spaceId}`).toString('base64');
export const unwrapForSelf = (accountKey: Uint8Array, spaceId: string, wrapped: string): Buffer =>
  open(derive(accountKey, 'wrap'), Buffer.from(wrapped, 'base64'), `team/${spaceId}`);

/**
 * A key on its way to another machine or person. `secret` is the part of a
 * login or invite code that is shown to the user and never sent to the server.
 */
export function wrapForTransfer(key: Uint8Array, purpose: 'login' | 'invite'): { secret: string; wrapped: string } {
  const raw = randomBytes(16);
  let secret = '';
  let bits = 0;
  let acc = 0;
  for (const byte of raw) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) { secret += BASE32[(acc >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) secret += BASE32[(acc << (5 - bits)) & 31];
  return { secret, wrapped: seal(derive(Buffer.from(secret, 'ascii'), `transfer/${purpose}`), key, purpose).toString('base64') };
}
export const unwrapFromTransfer = (secret: string, wrapped: string, purpose: 'login' | 'invite'): Buffer =>
  open(derive(Buffer.from(secret, 'ascii'), `transfer/${purpose}`), Buffer.from(wrapped, 'base64'), purpose);

/** What the server may know about a chunk; binding it stops the server moving a chunk elsewhere. */
export interface ChunkBinding {
  spaceId: string; hostId: string; provider: string; pathId: string;
  gen: number; offset: number; rawLen: number; codec: string;
}

export interface SpaceCipher {
  keyId: string;
  /** Stable opaque name of a file, so the server can tell streams apart without learning paths. */
  pathId(provider: string, path: string): string;
  sealMeta(pathId: string, meta: { path: string }): string;
  openMeta(pathId: string, sealed: string): { path: string };
  sealBody(binding: ChunkBinding, body: Uint8Array): Buffer;
  openBody(binding: ChunkBinding, sealed: Uint8Array): Buffer;
}

const bindingText = (b: ChunkBinding) =>
  JSON.stringify([b.spaceId, b.hostId, b.provider, b.pathId, b.gen, b.offset, b.rawLen, b.codec]);

export function spaceCipher(spaceKey: Uint8Array): SpaceCipher {
  const dataKey = derive(spaceKey, 'data');
  const metaKey = derive(spaceKey, 'meta');
  const pathKey = derive(spaceKey, 'path');
  return {
    keyId: createHash('sha256').update('obc/v2/keyid').update(spaceKey).digest('hex').slice(0, 16),
    pathId: (provider, path) => createHmac('sha256', pathKey).update(`${provider}\0${path}`).digest('hex'),
    sealMeta: (pathId, meta) => seal(metaKey, Buffer.from(JSON.stringify(meta), 'utf8'), pathId).toString('base64'),
    openMeta: (pathId, sealed) => JSON.parse(open(metaKey, Buffer.from(sealed, 'base64'), pathId).toString('utf8')) as { path: string },
    sealBody: (binding, body) => seal(dataKey, body, bindingText(binding)),
    openBody: (binding, sealed) => open(dataKey, sealed, bindingText(binding)),
  };
}
