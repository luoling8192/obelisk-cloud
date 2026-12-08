import { closeSync, ftruncateSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { ENC } from '../protocol/crypto.ts';
import type { SpaceCipher } from '../protocol/crypto.ts';
import { isSafeRelativePath } from '../protocol/paths.ts';
import type { PulledChunkHeader, SpaceInfo } from '../protocol/types.ts';
import type { Api } from './api.ts';
import type { Context, State } from './context.ts';
import { mirrorRoot, saveState } from './context.ts';
import { slug } from './sources.ts';


/** Directory names say whose history it is, because Obelisk shows the path of each session. */
export const spaceDirName = (space: Pick<SpaceInfo, 'id' | 'kind' | 'name'>) =>
  space.kind === 'personal' ? 'personal' : `team-${slug(space.name)}-${space.id.slice(0, 8)}`;
const hostDirName = (header: PulledChunkHeader) => `${slug(header.userName)}@${slug(header.hostName)}-${header.hostId.slice(0, 8)}`;

class MirrorGap extends Error {}

function apply(
  root: string, spaceId: string, cipher: SpaceCipher, header: PulledChunkHeader, body: Buffer,
  pulled: State['pulls'][string],
): boolean {
  const streams = pulled.streams;
  // The server is not trusted: a chunk that is not encrypted with this space's key could have been put there by anyone.
  if (header.enc !== ENC || typeof header.meta !== 'string') throw new Error(`chunk ${header.seq} is not end-to-end encrypted; refusing it`);
  if (header.keyId !== cipher.keyId) throw new Error(`chunk ${header.seq} was encrypted with another key (${String(header.keyId)})`);
  if ((header.provider !== 'claude' && header.provider !== 'codex') || !/^[0-9a-f]{64}$/.test(header.path)
    || !/^[0-9a-f-]{36}$/.test(header.hostId)) {
    throw new Error(`refusing a malformed chunk ${header.seq}`);
  }
  const { path } = cipher.openMeta(header.path, header.meta);
  if (!isSafeRelativePath(path) || cipher.pathId(header.provider, path) !== header.path) {
    throw new Error(`refusing chunk ${header.seq}: its file path is unsafe or does not match its name`);
  }
  const packed = cipher.openBody({
    spaceId, hostId: header.hostId, provider: header.provider, pathId: header.path,
    gen: header.gen, offset: header.offset, rawLen: header.rawLen, codec: header.codec,
  }, body);
  const raw = header.codec === 'zstd' ? zstdDecompressSync(packed) : packed;
  if (raw.byteLength !== header.rawLen) throw new Error(`chunk ${header.seq} decoded to ${raw.byteLength} bytes, expected ${header.rawLen}`);

  const key = `${header.hostId}|${header.provider}|${header.path}`;
  const known = streams[key];
  const restart = header.offset === 0 && (!known || header.gen > known.gen);
  if (!restart) {
    if (!known || header.gen !== known.gen || header.offset > known.size) throw new MirrorGap(key);
    if (header.offset + header.rawLen <= known.size) return false;
    if (header.offset < known.size) throw new MirrorGap(key);
  }
  const hostDir = hostDirName(header);
  (pulled.hosts ??= {})[hostDir] = { userName: header.userName, hostName: header.hostName, hostId: header.hostId };
  const target = join(root, hostDir, header.provider, path);
  mkdirSync(dirname(target), { recursive: true });
  let fd: number;
  try {
    fd = openSync(target, restart ? 'w' : 'r+');
  } catch (error) {
    if (!restart && (error as NodeJS.ErrnoException).code === 'ENOENT') throw new MirrorGap(key);
    throw error;
  }
  try {
    if (!restart) ftruncateSync(fd, header.offset);
    writeSync(fd, raw, 0, raw.byteLength, header.offset);
  } finally {
    closeSync(fd);
  }
  streams[key] = { gen: header.gen, size: header.offset + header.rawLen };
  return true;
}

export interface PullSummary { chunks: number; bytes: number; spaces: number; complete: boolean }

/** Brings other machines' transcripts into the mirror. Stops quietly when `signal` fires; the next run resumes. */
export async function pullAll(
  ctx: Context, state: State, api: Api, spaces: SpaceInfo[], ciphers: ReadonlyMap<string, SpaceCipher>, signal?: AbortSignal,
): Promise<PullSummary> {
  const summary: PullSummary = { chunks: 0, bytes: 0, spaces: 0, complete: true };
  for (const space of spaces) {
    const cipher = ciphers.get(space.id);
    if (!cipher) continue;
    const dir = spaceDirName(space);
    let pulled = state.pulls[space.id] ??= { cursor: 0, dir, streams: {} };
    pulled.dir = dir;
    pulled.space = { kind: space.kind, name: space.name };
    const root = join(mirrorRoot(ctx), dir);
    let touched = false;
    let restarted = false;
    for (;;) {
      let page;
      try {
        page = await api.pull(space.id, pulled.cursor, signal);
      } catch (error) {
        if (signal?.aborted) { summary.complete = false; break; }
        throw error;
      }
      try {
        for (const { header, body } of page.chunks) {
          if (apply(root, space.id, cipher, header, body, pulled)) {
            summary.chunks += 1;
            summary.bytes += header.rawLen;
            touched = true;
          }
        }
      } catch (error) {
        // The mirror and its bookkeeping disagree (a deleted file, a lost state
        // write). Replaying the space from the start rebuilds every stream.
        if (!(error instanceof MirrorGap) || restarted) throw error;
        restarted = true;
        pulled = state.pulls[space.id] = { cursor: 0, dir, streams: {}, space: { kind: space.kind, name: space.name } };
        continue;
      }
      pulled.cursor = page.cursor;
      saveState(ctx, state);
      if (!page.more) break;
    }
    if (touched) summary.spaces += 1;
    if (!summary.complete) break;
  }
  return summary;
}
