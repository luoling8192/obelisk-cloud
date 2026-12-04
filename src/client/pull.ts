import { closeSync, ftruncateSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { isSafeRelativePath } from '../protocol/paths.ts';
import type { PulledChunkHeader, SpaceInfo } from '../protocol/types.ts';
import type { Api } from './api.ts';
import type { Context, State } from './context.ts';
import { mirrorRoot, saveState } from './context.ts';

const slug = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'x';

/** Directory names say whose history it is, because Obelisk shows the path of each session. */
export const spaceDirName = (space: Pick<SpaceInfo, 'id' | 'kind' | 'name'>) =>
  space.kind === 'personal' ? 'personal' : `team-${slug(space.name)}-${space.id.slice(0, 8)}`;
const hostDirName = (header: PulledChunkHeader) => `${slug(header.userName)}@${slug(header.hostName)}-${header.hostId.slice(0, 8)}`;

class MirrorGap extends Error {}

function apply(root: string, header: PulledChunkHeader, body: Buffer, streams: Record<string, { gen: number; size: number }>): boolean {
  if ((header.provider !== 'claude' && header.provider !== 'codex') || !isSafeRelativePath(header.path)
    || !/^[0-9a-f-]{36}$/.test(header.hostId)) {
    throw new Error(`refusing a chunk with an unsafe target: ${String(header.provider)}:${String(header.path)}`);
  }
  if (header.enc !== 'none') throw new Error(`chunk ${header.seq} is encrypted with ${header.enc}; this client cannot read it yet`);
  const raw = header.codec === 'zstd' ? zstdDecompressSync(body) : body;
  if (raw.byteLength !== header.rawLen) throw new Error(`chunk ${header.seq} decoded to ${raw.byteLength} bytes, expected ${header.rawLen}`);

  const key = `${header.hostId}|${header.provider}|${header.path}`;
  const known = streams[key];
  const restart = header.offset === 0 && (!known || header.gen > known.gen);
  if (!restart) {
    if (!known || header.gen !== known.gen || header.offset > known.size) throw new MirrorGap(key);
    if (header.offset + header.rawLen <= known.size) return false;
    if (header.offset < known.size) throw new MirrorGap(key);
  }
  const target = join(root, hostDirName(header), header.provider, header.path);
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
export async function pullAll(ctx: Context, state: State, api: Api, spaces: SpaceInfo[], signal?: AbortSignal): Promise<PullSummary> {
  const summary: PullSummary = { chunks: 0, bytes: 0, spaces: 0, complete: true };
  for (const space of spaces) {
    const dir = spaceDirName(space);
    let pulled = state.pulls[space.id] ??= { cursor: 0, dir, streams: {} };
    pulled.dir = dir;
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
          if (apply(root, header, body, pulled.streams)) {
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
        pulled = state.pulls[space.id] = { cursor: 0, dir, streams: {} };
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
