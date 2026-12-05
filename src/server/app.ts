import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';

import { decodeFrames, encodeFrame } from '../protocol/frames.ts';
import { isSafeRelativePath } from '../protocol/paths.ts';
import { PROTOCOL_VERSION } from '../protocol/types.ts';
import type {
  AuthResponse, ChunkHeader, MeResponse, PulledChunkHeader, PushResult, SpaceInfo,
} from '../protocol/types.ts';
import type { BlobStore } from './blobstore.ts';
import { transaction } from './db.ts';

const MAX_JSON_BYTES = 64 * 1024;
const MAX_PUSH_BYTES = 64 * 1024 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_PULL_BYTES = 16 * 1024 * 1024;
const MAX_PULL_CHUNKS = 2000;
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface AppOptions {
  db: DatabaseSync;
  blobs: BlobStore;
  /** When set, creating an account needs this value. */
  registrationSecret?: string;
  /** Accept chunks that are not end-to-end encrypted. Off unless set: the server is meant to hold ciphertext only. */
  allowPlaintext?: boolean;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Caller { userId: string; userName: string; hostId: string; hostName: string }

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const now = () => new Date().toISOString();

function randomCode(length: number): string {
  let code = '';
  for (let i = 0; i < length; i++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return code;
}

function cleanName(value: unknown, what: string): string {
  if (typeof value !== 'string') throw new HttpError(400, `${what} is required`);
  const name = value.trim();
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,62}$/u.test(name)) {
    throw new HttpError(400, `${what} must be 1-63 letters, digits, spaces, dots, dashes or underscores`);
  }
  return name;
}

function cleanHostId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/.test(value)) throw new HttpError(400, 'hostId must be a UUID');
  return value;
}

function cleanWrapped(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length < 40 || value.length > 512 || !/^[A-Za-z0-9+/]+=*$/.test(value)) {
    throw new HttpError(400, `${what} is required`);
  }
  return value;
}

function cleanKeyCheck(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{32}$/.test(value)) throw new HttpError(400, 'keyCheck is required; this server needs a client with end-to-end encryption');
  return value;
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let total = 0;
  for await (const part of req as AsyncIterable<Buffer>) {
    total += part.byteLength;
    if (total > limit) throw new HttpError(413, `request body is larger than ${limit} bytes`);
    parts.push(part);
  }
  return Buffer.concat(parts);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readBody(req, MAX_JSON_BYTES);
  if (body.byteLength === 0) return {};
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, 'request body must be a JSON object');
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.byteLength });
  res.end(body);
}

export function createApp({ db, blobs, registrationSecret, allowPlaintext = false }: AppOptions) {
  function issueToken(userId: string, hostId: string, hostName: string): string {
    const owner = db.prepare('SELECT user_id FROM hosts WHERE id = ?').get(hostId) as { user_id: string } | undefined;
    if (owner && owner.user_id !== userId) throw new HttpError(409, 'this host id belongs to another account');
    if (owner) db.prepare('UPDATE hosts SET name = ? WHERE id = ?').run(hostName, hostId);
    else db.prepare('INSERT INTO hosts (id, user_id, name, created_at) VALUES (?, ?, ?, ?)').run(hostId, userId, hostName, now());
    const token = `obc_${randomBytes(32).toString('hex')}`;
    db.prepare('INSERT INTO tokens (token_hash, user_id, host_id, created_at) VALUES (?, ?, ?, ?)')
      .run(sha256(token), userId, hostId, now());
    return token;
  }

  function authenticate(req: IncomingMessage): Caller {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new HttpError(401, 'missing bearer token');
    const row = db.prepare(`
      SELECT u.id AS userId, u.name AS userName, h.id AS hostId, h.name AS hostName
      FROM tokens t JOIN users u ON u.id = t.user_id JOIN hosts h ON h.id = t.host_id
      WHERE t.token_hash = ?`).get(sha256(token)) as Caller | undefined;
    if (!row) throw new HttpError(401, 'invalid token');
    return row;
  }

  function requireMember(spaceId: string, caller: Caller): { kind: 'personal' | 'team'; role: 'owner' | 'member' } {
    const row = db.prepare(`
      SELECT s.kind AS kind, m.role AS role FROM members m JOIN spaces s ON s.id = m.space_id
      WHERE m.space_id = ? AND m.user_id = ?`).get(spaceId, caller.userId) as
      { kind: 'personal' | 'team'; role: 'owner' | 'member' } | undefined;
    // Same answer for "no such space" and "not a member", so ids cannot be probed.
    if (!row) throw new HttpError(404, 'space not found');
    return row;
  }

  function listSpaces(userId: string): SpaceInfo[] {
    const spaces = db.prepare(`
      SELECT s.id AS id, s.kind AS kind, s.name AS name, m.role AS role, m.wrapped_key AS wrappedKey
      FROM members m JOIN spaces s ON s.id = m.space_id
      WHERE m.user_id = ? ORDER BY s.kind, s.name`).all(userId) as unknown as
      (Omit<SpaceInfo, 'members' | 'wrappedKey'> & { wrappedKey: string | null })[];
    const members = db.prepare(`
      SELECT u.name AS userName, m.role AS role FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.space_id = ? ORDER BY u.name`);
    return spaces.map(({ wrappedKey, ...space }) => ({
      ...space, ...(wrappedKey === null ? {} : { wrappedKey }),
      members: members.all(space.id) as unknown as SpaceInfo['members'],
    }));
  }

  function register(body: Record<string, unknown>): AuthResponse {
    if (registrationSecret) {
      const given = Buffer.from(typeof body['secret'] === 'string' ? body['secret'] : '');
      const expected = Buffer.from(registrationSecret);
      if (given.byteLength !== expected.byteLength || !timingSafeEqual(given, expected)) {
        throw new HttpError(403, 'registration secret is missing or wrong');
      }
    }
    const name = cleanName(body['name'], 'name');
    const hostName = cleanName(body['hostName'], 'hostName');
    const hostId = cleanHostId(body['hostId']);
    const check = cleanKeyCheck(body['keyCheck']);
    return transaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) throw new HttpError(409, `the name "${name}" is taken`);
      const userId = randomUUID();
      const spaceId = randomUUID();
      db.prepare('INSERT INTO users (id, name, key_check, created_at) VALUES (?, ?, ?, ?)').run(userId, name, check, now());
      db.prepare('INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(spaceId, 'personal', 'personal', userId, now());
      db.prepare('INSERT INTO members (space_id, user_id, role) VALUES (?, ?, ?)').run(spaceId, userId, 'owner');
      return { token: issueToken(userId, hostId, hostName), user: { id: userId, name }, personalSpaceId: spaceId, keyCheck: check };
    });
  }

  function login(body: Record<string, unknown>): AuthResponse {
    const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
    const hostName = cleanName(body['hostName'], 'hostName');
    const hostId = cleanHostId(body['hostId']);
    return transaction(db, () => {
      const row = db.prepare('SELECT user_id, expires_at, wrapped_key FROM login_codes WHERE code_hash = ?')
        .get(sha256(code)) as { user_id: string; expires_at: number; wrapped_key: string | null } | undefined;
      if (!row || row.expires_at < Date.now()) throw new HttpError(403, 'login code is wrong or expired');
      db.prepare('DELETE FROM login_codes WHERE code_hash = ?').run(sha256(code));
      const user = db.prepare('SELECT id, name, key_check FROM users WHERE id = ?').get(row.user_id) as { id: string; name: string; key_check: string | null };
      const space = db.prepare("SELECT id FROM spaces WHERE owner_id = ? AND kind = 'personal'").get(user.id) as { id: string };
      return {
        token: issueToken(user.id, hostId, hostName), user: { id: user.id, name: user.name }, personalSpaceId: space.id,
        keyCheck: user.key_check, ...(row.wrapped_key === null ? {} : { wrappedKey: row.wrapped_key }),
      };
    });
  }

  function push(spaceId: string, caller: Caller, payload: Buffer): PushResult[] {
    const frames = decodeFrames<ChunkHeader>(payload);
    return frames.map(({ header, body }): PushResult => {
      if (header.v !== PROTOCOL_VERSION) return { ok: false, error: `unsupported protocol version ${String(header.v)}` };
      if (header.provider !== 'claude' && header.provider !== 'codex') return { ok: false, error: 'unknown provider' };
      if (!isSafeRelativePath(header.path)) return { ok: false, error: 'unsafe path' };
      if (header.codec !== 'zstd' && header.codec !== 'none') return { ok: false, error: 'unknown codec' };
      if (header.enc !== 'none' && header.enc !== 'aes-256-gcm') return { ok: false, error: 'unknown encryption' };
      if (header.enc === 'none') {
        if (!allowPlaintext) return { ok: false, error: 'this server accepts end-to-end encrypted chunks only' };
      } else if (!/^[0-9a-f]{64}$/.test(header.path) || typeof header.meta !== 'string' || header.meta.length > 4096
        || typeof header.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(header.keyId)) {
        return { ok: false, error: 'an encrypted chunk needs an opaque path, meta and keyId' };
      }
      if (![header.gen, header.offset, header.rawLen].every((n) => Number.isSafeInteger(n) && n >= 0) || header.gen < 1) {
        return { ok: false, error: 'invalid gen, offset or rawLen' };
      }
      if (body.byteLength > MAX_CHUNK_BYTES || header.rawLen > MAX_CHUNK_BYTES) return { ok: false, error: 'chunk too large' };
      return transaction(db, () => {
        const stream = db.prepare(`
          SELECT id, gen, size FROM streams WHERE space_id = ? AND host_id = ? AND provider = ? AND path = ?`)
          .get(spaceId, caller.hostId, header.provider, header.path) as { id: number; gen: number; size: number } | undefined;
        if (stream && header.gen === stream.gen && header.offset + header.rawLen <= stream.size) {
          return { ok: true, seq: null };
        }
        const appends = stream !== undefined && header.gen === stream.gen && header.offset === stream.size;
        const restarts = header.offset === 0 && (stream === undefined || header.gen > stream.gen);
        if (!appends && !restarts) return { ok: false, conflict: { gen: stream?.gen ?? 0, size: stream?.size ?? 0 } };
        const blobKey = blobs.put(body);
        const size = header.offset + header.rawLen;
        let streamId: number;
        if (stream) {
          streamId = stream.id;
          db.prepare('UPDATE streams SET gen = ?, size = ? WHERE id = ?').run(header.gen, size, stream.id);
        } else {
          streamId = Number(db.prepare(`
            INSERT INTO streams (space_id, host_id, provider, path, gen, size) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(spaceId, caller.hostId, header.provider, header.path, header.gen, size).lastInsertRowid);
        }
        const seq = Number(db.prepare(`
          INSERT INTO chunks (space_id, stream_id, gen, offset, raw_len, codec, enc, key_id, meta, blob_key, blob_len, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(spaceId, streamId, header.gen, header.offset, header.rawLen, header.codec, header.enc,
            header.keyId ?? null, header.meta ?? null, blobKey, body.byteLength, now()).lastInsertRowid);
        return { ok: true, seq };
      });
    });
  }

  function pull(spaceId: string, caller: Caller, kind: 'personal' | 'team', after: number, maxBytes: number) {
    // A machine never needs its own chunks back. In a team space the caller's
    // other machines are skipped too: their history arrives through the personal space.
    const rows = db.prepare(`
      SELECT c.seq AS seq, c.gen AS gen, c.offset AS offset, c.raw_len AS rawLen, c.codec AS codec, c.enc AS enc,
             c.key_id AS keyId, c.meta AS meta, c.blob_key AS blobKey, c.blob_len AS blobLen,
             s.provider AS provider, s.path AS path,
             h.id AS hostId, h.name AS hostName, u.name AS userName
      FROM chunks c JOIN streams s ON s.id = c.stream_id JOIN hosts h ON h.id = s.host_id JOIN users u ON u.id = h.user_id
      WHERE c.space_id = ? AND c.seq > ? AND c.gen = s.gen AND h.id <> ? AND (? = 'personal' OR h.user_id <> ?)
      ORDER BY c.seq LIMIT ?`)
      .all(spaceId, after, caller.hostId, kind, caller.userId, MAX_PULL_CHUNKS + 1) as unknown as
      (Omit<PulledChunkHeader, 'keyId' | 'meta'> & { blobKey: string; keyId: string | null; meta: string | null })[];
    const parts: Buffer[] = [];
    let bytes = 0;
    let cursor = after;
    let more = false;
    for (const [index, row] of rows.entries()) {
      if (index >= MAX_PULL_CHUNKS || (parts.length > 0 && bytes + row.blobLen > maxBytes)) { more = true; break; }
      const { blobKey, keyId, meta, ...rest } = row;
      const header: PulledChunkHeader = {
        ...rest, v: PROTOCOL_VERSION,
        ...(keyId === null ? {} : { keyId }), ...(meta === null ? {} : { meta }),
      };
      parts.push(encodeFrame(header, blobs.get(blobKey)));
      bytes += row.blobLen;
      cursor = row.seq;
    }
    if (!more) {
      const head = db.prepare('SELECT MAX(seq) AS seq FROM chunks WHERE space_id = ?').get(spaceId) as { seq: number | null };
      cursor = Math.max(cursor, head.seq ?? 0);
    }
    return { body: Buffer.concat(parts), cursor, more };
  }

  /** Removes everything the caller's account uploaded to a space, from all of its machines. */
  function purge(spaceId: string, caller: Caller): { streams: number; chunks: number } {
    const blobKeys = transaction(db, () => {
      const streams = db.prepare(`
        SELECT s.id AS id FROM streams s JOIN hosts h ON h.id = s.host_id WHERE s.space_id = ? AND h.user_id = ?`)
        .all(spaceId, caller.userId) as { id: number }[];
      const keys = new Set<string>();
      let chunks = 0;
      for (const { id } of streams) {
        for (const row of db.prepare('SELECT blob_key FROM chunks WHERE stream_id = ?').all(id) as { blob_key: string }[]) {
          keys.add(row.blob_key);
          chunks += 1;
        }
        db.prepare('DELETE FROM chunks WHERE stream_id = ?').run(id);
        db.prepare('DELETE FROM streams WHERE id = ?').run(id);
      }
      const stillUsed = db.prepare('SELECT 1 FROM chunks WHERE blob_key = ? LIMIT 1');
      return { streams: streams.length, chunks, orphans: [...keys].filter((key) => !stillUsed.get(key)) };
    });
    // Files go after the commit: a crash in between leaves unreferenced files, never dangling rows.
    for (const key of blobKeys.orphans) blobs.delete(key);
    return { streams: blobKeys.streams, chunks: blobKeys.chunks };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const is = (m: string, p: string) => method === m && path === p;

    if (is('GET', '/healthz') || is('GET', '/')) return sendJson(res, 200, { ok: true, service: 'obelisk-cloud', protocol: PROTOCOL_VERSION });
    if (is('POST', '/v1/register')) return sendJson(res, 201, register(await readJson(req)));
    if (is('POST', '/v1/login')) return sendJson(res, 200, login(await readJson(req)));

    const caller = authenticate(req);

    if (is('GET', '/v1/me')) {
      const me: MeResponse = {
        user: {
          id: caller.userId, name: caller.userName,
          keyCheck: (db.prepare('SELECT key_check FROM users WHERE id = ?').get(caller.userId) as { key_check: string | null }).key_check,
        },
        host: { id: caller.hostId, name: caller.hostName },
        spaces: listSpaces(caller.userId),
      };
      return sendJson(res, 200, me);
    }
    if (is('POST', '/v1/key-check')) {
      // For an account made before encryption existed: its first upgraded machine sets the check, once.
      const check = cleanKeyCheck((await readJson(req))['keyCheck']);
      const changed = db.prepare('UPDATE users SET key_check = ? WHERE id = ? AND key_check IS NULL').run(check, caller.userId).changes;
      if (changed === 0) throw new HttpError(409, 'this account already has an encryption key');
      return sendJson(res, 200, { keyCheck: check });
    }
    if (is('POST', '/v1/login-codes')) {
      const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
      const code = randomCode(10);
      db.prepare('DELETE FROM login_codes WHERE expires_at < ?').run(Date.now());
      db.prepare('INSERT INTO login_codes (code_hash, user_id, expires_at, wrapped_key) VALUES (?, ?, ?, ?)')
        .run(sha256(code), caller.userId, Date.now() + LOGIN_CODE_TTL_MS, wrappedKey);
      return sendJson(res, 201, { code, expiresInSeconds: LOGIN_CODE_TTL_MS / 1000 });
    }
    if (is('POST', '/v1/teams')) {
      const body = await readJson(req);
      const name = cleanName(body['name'], 'name');
      const id = cleanHostId(body['id']);
      const wrappedKey = cleanWrapped(body['wrappedKey'], 'wrappedKey');
      transaction(db, () => {
        if (db.prepare('SELECT 1 FROM spaces WHERE id = ?').get(id)) throw new HttpError(409, 'team id is taken');
        db.prepare('INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, 'team', name, caller.userId, now());
        db.prepare('INSERT INTO members (space_id, user_id, role, wrapped_key) VALUES (?, ?, ?, ?)').run(id, caller.userId, 'owner', wrappedKey);
      });
      return sendJson(res, 201, { id, name });
    }
    if (is('POST', '/v1/teams/join')) {
      const body = await readJson(req);
      const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
      const joined = transaction(db, () => {
        const invite = db.prepare('SELECT space_id, expires_at, used_by, wrapped_key FROM invites WHERE code_hash = ?')
          .get(sha256(code)) as { space_id: string; expires_at: number; used_by: string | null; wrapped_key: string | null } | undefined;
        if (!invite || invite.used_by !== null || invite.expires_at < Date.now()) {
          throw new HttpError(403, 'invite code is wrong, used or expired');
        }
        db.prepare('UPDATE invites SET used_by = ? WHERE code_hash = ?').run(caller.userId, sha256(code));
        db.prepare('INSERT OR IGNORE INTO members (space_id, user_id, role) VALUES (?, ?, ?)')
          .run(invite.space_id, caller.userId, 'member');
        const space = db.prepare('SELECT id, name FROM spaces WHERE id = ?').get(invite.space_id) as { id: string; name: string };
        return { ...space, wrappedKey: invite.wrapped_key };
      });
      return sendJson(res, 200, joined);
    }

    const spaceRoute = /^\/v1\/spaces\/([0-9a-f-]{36})\/(invites|push|pull|my-key|purge)$/.exec(path);
    if (spaceRoute) {
      const spaceId = spaceRoute[1]!;
      const action = spaceRoute[2]!;
      const membership = requireMember(spaceId, caller);
      if (action === 'invites' && method === 'POST') {
        if (membership.kind !== 'team') throw new HttpError(400, 'only a team can have invites');
        if (membership.role !== 'owner') throw new HttpError(403, 'only the team owner can invite');
        const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
        const code = randomCode(16);
        db.prepare('INSERT INTO invites (code_hash, space_id, created_by, expires_at, wrapped_key) VALUES (?, ?, ?, ?, ?)')
          .run(sha256(code), spaceId, caller.userId, Date.now() + INVITE_TTL_MS, wrappedKey);
        return sendJson(res, 201, { code, expiresInSeconds: INVITE_TTL_MS / 1000 });
      }
      if (action === 'my-key' && method === 'PUT') {
        // A member keeps the team key on the server encrypted for their own account, so their other machines can read it.
        const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
        db.prepare('UPDATE members SET wrapped_key = ? WHERE space_id = ? AND user_id = ?').run(wrappedKey, spaceId, caller.userId);
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'purge' && method === 'POST') return sendJson(res, 200, purge(spaceId, caller));
      if (action === 'push' && method === 'POST') {
        return sendJson(res, 200, { results: push(spaceId, caller, await readBody(req, MAX_PUSH_BYTES)) });
      }
      if (action === 'pull' && method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const maxBytes = Number(url.searchParams.get('maxBytes') ?? DEFAULT_PULL_BYTES);
        if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, 'after must be a non-negative integer');
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new HttpError(400, 'maxBytes must be a positive integer');
        const result = pull(spaceId, caller, membership.kind, after, Math.min(maxBytes, MAX_PUSH_BYTES));
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': result.body.byteLength,
          'x-obc-cursor': String(result.cursor),
          'x-obc-more': result.more ? '1' : '0',
        });
        res.end(result.body);
        return;
      }
    }
    throw new HttpError(404, 'not found');
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await route(req, res);
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
      console.error(error);
      sendJson(res, 500, { error: 'internal error' });
    }
  };
}
