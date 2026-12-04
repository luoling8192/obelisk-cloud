// Wire contract shared by the server and the sync client.

export const PROTOCOL_VERSION = 1;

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
  /** Path relative to the provider root, with forward slashes. */
  path: string;
  gen: number;
  offset: number;
  rawLen: number;
  codec: 'zstd' | 'none';
  /** `none` until end-to-end encryption lands; `keyId` names the space key. */
  enc: 'none' | 'xchacha20poly1305';
  keyId?: string;
  blobLen: number;
  /** Project directory the transcript belongs to, when the client knows it. */
  project?: string;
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
  members: { userName: string; role: 'owner' | 'member' }[];
}

export interface MeResponse {
  user: { id: string; name: string };
  host: { id: string; name: string };
  spaces: SpaceInfo[];
}

export interface AuthResponse {
  token: string;
  user: { id: string; name: string };
  personalSpaceId: string;
}
