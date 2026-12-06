// Wire contract shared by the server and the sync client.

export const PROTOCOL_VERSION = 2;

/** Providers whose transcripts are plain files under one root directory. */
export type ProviderId = 'claude' | 'codex';

/**
 * One contiguous byte range of one source file.
 *
 * A stream is (space, host, provider, path). `gen` rises when the source file
 * was rewritten instead of appended to; a chunk of a new generation always
 * starts at offset 0 and replaces what the mirror holds for that stream.
 */
export interface ChunkHeader {
  v: number;
  provider: ProviderId;
  /**
   * Encrypted chunks: an opaque 64-hex name of the file (keyed hash of its path).
   * Unencrypted chunks: the path relative to the provider root, forward slashes.
   */
  path: string;
  gen: number;
  offset: number;
  /** Bytes of the file this chunk covers, before compression and encryption. */
  rawLen: number;
  codec: 'zstd' | 'none';
  enc: 'none' | 'aes-256-gcm';
  /** Which space key encrypted the chunk. */
  keyId?: string;
  /** Encrypted `{ path }`, readable by holders of the space key. */
  meta?: string;
  blobLen: number;
}

/** What the server adds to a chunk when another machine pulls it. */
export interface PulledChunkHeader extends ChunkHeader {
  seq: number;
  hostId: string;
  hostName: string;
  userName: string;
}

export type PushResult =
  | { ok: true; seq: number | null }
  | { ok: false; conflict: { gen: number; size: number } }
  | { ok: false; error: string };

export interface SpaceInfo {
  id: string;
  kind: 'personal' | 'team';
  name: string;
  role: 'owner' | 'member';
  /** Team spaces: the space key, encrypted for the caller's account. */
  wrappedKey?: string;
  members: { userName: string; role: 'owner' | 'member' }[];
}

export interface MeResponse {
  user: { id: string; name: string; keyCheck: string | null };
  host: { id: string; name: string };
  spaces: SpaceInfo[];
}

export interface AuthResponse {
  token: string;
  user: { id: string; name: string };
  personalSpaceId: string;
  keyCheck: string | null;
  /** Login by code: the account key, encrypted under the part of the code the server never saw. */
  wrappedKey?: string;
}
