import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { zstdCompressSync } from 'node:zlib';

import { encodeFrame } from '../protocol/frames.ts';
import { ENC } from '../protocol/crypto.ts';
import type { SpaceCipher } from '../protocol/crypto.ts';
import { PROTOCOL_VERSION } from '../protocol/types.ts';
import type { ChunkHeader } from '../protocol/types.ts';
import type { Api } from './api.ts';
import type { Config, Context, State, UploadState } from './context.ts';
import { saveState } from './context.ts';
import { isInside, projectOf, scanSources } from './scan.ts';
import type { SourceFile } from './scan.ts';

const CHUNK_BYTES = 4 * 1024 * 1024;
const BATCH_BYTES = 16 * 1024 * 1024;
const BATCH_FRAMES = 400;
const CHECK_WINDOW = 256;
const MAX_PASSES = 3;

function readRange(file: string, start: number, end: number): Buffer {
  const buffer = Buffer.alloc(Math.max(0, end - start));
  const fd = openSync(file, 'r');
  try {
    let done = 0;
    while (done < buffer.byteLength) {
      const read = readSync(fd, buffer, done, buffer.byteLength - done, start + done);
      if (read === 0) break;
      done += read;
    }
    return buffer.subarray(0, done);
  } finally {
    closeSync(fd);
  }
}

const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const windowCheck = (file: string, uploaded: number) => digest(readRange(file, Math.max(0, uploaded - CHECK_WINDOW), uploaded));

/** End of the last complete line, so a mirror never ends in half a record. */
function lineAlignedEnd(file: string, from: number, size: number): number {
  let end = size;
  while (end > from) {
    const start = Math.max(from, end - 64 * 1024);
    const tail = readRange(file, start, end);
    const newline = tail.lastIndexOf(0x0a);
    if (newline >= 0) return start + newline + 1;
    end = start;
  }
  return from;
}

/** A chunk before encryption: `header.path` is still the real path and `body` the compressed bytes. */
interface Planned { file: SourceFile; key: string; header: ChunkHeader; body: Buffer; next: UploadState }

/** Encrypts a planned chunk for one space. After this the server sees an opaque file name, sizes, and ciphertext. */
function sealChunk(item: Planned, cipher: SpaceCipher, spaceId: string, hostId: string): Buffer {
  const { provider, path, gen, offset, rawLen, codec } = item.header;
  const pathId = cipher.pathId(provider, path);
  const body = cipher.sealBody({ spaceId, hostId, provider, pathId, gen, offset, rawLen, codec }, item.body);
  const header: ChunkHeader = {
    v: PROTOCOL_VERSION, provider, path: pathId, gen, offset, rawLen, codec,
    enc: ENC, keyId: cipher.keyId, meta: cipher.sealMeta(pathId, { path }), blobLen: body.byteLength,
  };
  return encodeFrame(header, body);
}

/** Works out which bytes of one file a space still lacks. Updates `entry` when the file was rewritten. */
function* plan(file: SourceFile, key: string, entry: UploadState | undefined): Generator<Planned> {
  const chunk = (gen: number, offset: number, raw: Buffer): Pick<Planned, 'header' | 'body'> => {
    // A compressed transcript would not shrink again; send its bytes as they are.
    const codec = file.mode === 'binary' ? 'none' : 'zstd';
    const body = codec === 'zstd' ? zstdCompressSync(raw) : raw;
    return {
      body,
      header: {
        v: PROTOCOL_VERSION, provider: file.provider, path: file.path, gen, offset, rawLen: raw.byteLength,
        codec, enc: 'none', blobLen: body.byteLength,
      },
    };
  };
  if (entry && entry.size === file.size && entry.mtimeMs === file.mtimeMs) return;

  if (file.mode === 'replace') {
    const raw = readRange(file.absolute, 0, file.size);
    const check = digest(raw);
    if (entry?.check === check) return;
    const gen = (entry?.gen ?? 0) + 1;
    yield { file, key, ...chunk(gen, 0, raw), next: { gen, uploaded: raw.byteLength, check, size: file.size, mtimeMs: file.mtimeMs } };
    return;
  }

  let gen = entry?.gen ?? 1;
  let uploaded = entry?.uploaded ?? 0;
  if (entry && (file.size < uploaded || windowCheck(file.absolute, uploaded) !== entry.check)) {
    gen += 1;
    uploaded = 0;
  }
  // Text is sent up to its last complete line; a compressed file has no lines and is sent whole.
  const end = file.mode === 'binary' ? file.size : lineAlignedEnd(file.absolute, uploaded, file.size);
  while (uploaded < end) {
    const raw = readRange(file.absolute, uploaded, Math.min(end, uploaded + CHUNK_BYTES));
    if (raw.byteLength === 0) return;
    const part = chunk(gen, uploaded, raw);
    uploaded += raw.byteLength;
    yield {
      file, key, ...part,
      next: { gen, uploaded, check: windowCheck(file.absolute, uploaded), size: uploaded === end ? file.size : -1, mtimeMs: file.mtimeMs },
    };
  }
}

export interface PushSummary { chunks: number; bytes: number; files: number; spaces: number }

/** Which spaces a file goes to: the personal space, plus each team its project is shared with. */
function targetsOf(project: string | null, config: Config & { personalSpaceId: string }): string[] {
  if (project !== null && config.excludes.some((dir) => isInside(project, dir))) return [];
  const teams = project === null ? [] : config.shares.filter((share) => isInside(project, share.project)).map((share) => share.spaceId);
  return [...new Set([config.personalSpaceId, ...teams])];
}

export async function pushAll(
  ctx: Context, config: Config & { personalSpaceId: string }, state: State, api: Api, ciphers: ReadonlyMap<string, SpaceCipher>,
): Promise<PushSummary> {
  const summary: PushSummary = { chunks: 0, bytes: 0, files: 0, spaces: 0 };
  const touchedFiles = new Set<string>();
  const touchedSpaces = new Set<string>();

  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const sources = scanSources(ctx);
    const byKey = new Map(sources.map((file) => [`${file.provider}:${file.path}`, file]));
    const perSpace = new Map<string, { file: SourceFile; key: string }[]>();
    for (const [key, file] of byKey) {
      const project = projectOf(file, state, byKey);
      for (const spaceId of targetsOf(project, config)) {
        let list = perSpace.get(spaceId);
        if (!list) perSpace.set(spaceId, list = []);
        list.push({ file, key });
      }
    }

    let retry = false;
    for (const [spaceId, items] of perSpace) {
      // Without the space's key nothing can be uploaded to it; the caller has already reported that.
      const cipher = ciphers.get(spaceId);
      if (!cipher) continue;
      const uploads = state.uploads[spaceId] ??= {};
      let batch: Planned[] = [];
      let batchBytes = 0;
      const flush = async () => {
        if (batch.length === 0) return;
        const sent = batch;
        batch = [];
        batchBytes = 0;
        const results = await api.push(spaceId, Buffer.concat(sent.map((item) => sealChunk(item, cipher, spaceId, config.hostId))));
        const failed = new Set<string>();
        for (const [index, item] of sent.entries()) {
          const result = results[index];
          if (failed.has(item.key)) continue;
          if (result?.ok) {
            uploads[item.key] = item.next;
            if (result.seq !== null) {
              summary.chunks += 1;
              summary.bytes += item.header.rawLen;
              touchedFiles.add(item.key);
              touchedSpaces.add(spaceId);
            }
            continue;
          }
          failed.add(item.key);
          retry = true;
          if (result && 'conflict' in result) {
            // The server knows a different history for this file. Resume from
            // what it has when it is on our generation, else start a new one.
            const mine = uploads[item.key];
            const { gen, size } = result.conflict;
            if (gen === item.header.gen && size <= item.file.size) {
              uploads[item.key] = { gen, uploaded: size, check: windowCheck(item.file.absolute, size), size: -1, mtimeMs: -1 };
            } else {
              uploads[item.key] = { gen: Math.max(gen, mine?.gen ?? 0, item.header.gen), uploaded: 0, check: '!', size: -1, mtimeMs: -1 };
            }
          } else {
            throw new Error(`server refused ${item.file.provider}:${item.file.path}: ${result && 'error' in result ? result.error : 'no result'}`);
          }
        }
        saveState(ctx, state);
      };

      for (const { file, key } of items) {
        let fresh: SourceFile;
        try {
          const stat = statSync(file.absolute);
          fresh = { ...file, size: stat.size, mtimeMs: stat.mtimeMs };
        } catch { continue; }
        for (const planned of plan(fresh, key, uploads[key])) {
          batch.push(planned);
          batchBytes += planned.body.byteLength;
          if (batchBytes >= BATCH_BYTES || batch.length >= BATCH_FRAMES) await flush();
        }
      }
      await flush();
    }
    saveState(ctx, state);
    if (!retry) break;
  }
  summary.files = touchedFiles.size;
  summary.spaces = touchedSpaces.size;
  return summary;
}
