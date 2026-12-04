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

export function createApp({ db, blobs, registrationSecret }: AppOptions) {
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
      SELECT s.id AS id, s.kind AS kind, s.name AS name, m.role AS role
      FROM members m JOIN spaces s ON s.id = m.space_id
      WHERE m.user_id = ? ORDER BY s.kind, s.name`).all(userId) as unknown as Omit<SpaceInfo, 'members'>[];
    const members = db.prepare(`
      SELECT u.name AS userName, m.role AS role FROM members m JOIN users u ON u.id = m.user_id
      WHERE m.space_id = ? ORDER BY u.name`);
    return spaces.map((space) => ({ ...space, members: members.all(space.id) as unknown as SpaceInfo['members'] }));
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
    return transaction(db, () => {
      if (db.prepare('SELECT 1 FROM users WHERE name = ?').get(name)) throw new HttpError(409, `the name "${name}" is taken`);
      const userId = randomUUID();
      const spaceId = randomUUID();
      db.prepare('INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)').run(userId, name, now());
      db.prepare('INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(spaceId, 'personal', 'personal', userId, now());
      db.prepare('INSERT INTO members (space_id, user_id, role) VALUES (?, ?, ?)').run(spaceId, userId, 'owner');
      return { token: issueToken(userId, hostId, hostName), user: { id: userId, name }, personalSpaceId: spaceId };
    });
  }

  function login(body: Record<string, unknown>): AuthResponse {
    const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
    const hostName = cleanName(body['hostName'], 'hostName');
    const hostId = cleanHostId(body['hostId']);
    return transaction(db, () => {
      const row = db.prepare('SELECT user_id, expires_at FROM login_codes WHERE code_hash = ?')
        .get(sha256(code)) as { user_id: string; expires_at: number } | undefined;
      if (!row || row.expires_at < Date.now()) throw new HttpError(403, 'login code is wrong or expired');
      db.prepare('DELETE FROM login_codes WHERE code_hash = ?').run(sha256(code));
      const user = db.prepare('SELECT id, name FROM users WHERE id = ?').get(row.user_id) as { id: string; name: string };
      const space = db.prepare("SELECT id FROM spaces WHERE owner_id = ? AND kind = 'personal'").get(user.id) as { id: string };
      return { token: issueToken(user.id, hostId, hostName), user, personalSpaceId: space.id };
    });
  }

  function push(spaceId: string, caller: Caller, payload: Buffer): PushResult[] {
    const frames = decodeFrames<ChunkHeader>(payload);
    return frames.map(({ header, body }): PushResult => {
      if (header.v !== PROTOCOL_VERSION) return { ok: false, error: `unsupported protocol version ${String(header.v)}` };
      if (header.provider !== 'claude' && header.provider !== 'codex') return { ok: false, error: 'unknown provider' };
      if (!isSafeRelativePath(header.path)) return { ok: false, error: 'unsafe path' };
      if (header.codec !== 'zstd' && header.codec !== 'none') return { ok: false, error: 'unknown codec' };
      if (header.enc !== 'none' && header.enc !== 'xchacha20poly1305') return { ok: false, error: 'unknown encryption' };
      if (![header.gen, header.offset, header.rawLen].every((n) => Number.isSafeInteger(n) && n >= 0) || header.gen < 1) {
        return { ok: false, error: 'invalid gen, offset or rawLen' };
      }
      if (body.byteLength > MAX_CHUNK_BYTES || header.rawLen > MAX_CHUNK_BYTES) return { ok: false, error: 'chunk too large' };
      const project = typeof header.project === 'string' ? header.project.slice(0, 1024) : null;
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
          db.prepare('UPDATE streams SET gen = ?, size = ?, project = COALESCE(?, project) WHERE id = ?')
            .run(header.gen, size, project, stream.id);
        } else {
          streamId = Number(db.prepare(`
            INSERT INTO streams (space_id, host_id, provider, path, gen, size, project) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(spaceId, caller.hostId, header.provider, header.path, header.gen, size, project).lastInsertRowid);
        }
        const seq = Number(db.prepare(`
          INSERT INTO chunks (space_id, stream_id, gen, offset, raw_len, codec, enc, key_id, blob_key, blob_len, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(spaceId, streamId, header.gen, header.offset, header.rawLen, header.codec, header.enc,
            header.keyId ?? null, blobKey, body.byteLength, now()).lastInsertRowid);
        return { ok: true, seq };
      });
    });
  }

  function pull(spaceId: string, caller: Caller, kind: 'personal' | 'team', after: number, maxBytes: number) {
    // A machine never needs its own chunks back. In a team space the caller's
    // other machines are skipped too: their history arrives through the personal space.
    const rows = db.prepare(`
      SELECT c.seq AS seq, c.gen AS gen, c.offset AS offset, c.raw_len AS rawLen, c.codec AS codec, c.enc AS enc,
             c.key_id AS keyId, c.blob_key AS blobKey, c.blob_len AS blobLen,
             s.provider AS provider, s.path AS path, s.project AS project,
             h.id AS hostId, h.name AS hostName, u.name AS userName
      FROM chunks c JOIN streams s ON s.id = c.stream_id JOIN hosts h ON h.id = s.host_id JOIN users u ON u.id = h.user_id
      WHERE c.space_id = ? AND c.seq > ? AND c.gen = s.gen AND h.id <> ? AND (? = 'personal' OR h.user_id <> ?)
      ORDER BY c.seq LIMIT ?`)
      .all(spaceId, after, caller.hostId, kind, caller.userId, MAX_PULL_CHUNKS + 1) as unknown as
      (PulledChunkHeader & { blobKey: string; keyId: string | null; project: string | null })[];
    const parts: Buffer[] = [];
    let bytes = 0;
    let cursor = after;
    let more = false;
    for (const [index, row] of rows.entries()) {
      if (index >= MAX_PULL_CHUNKS || (parts.length > 0 && bytes + row.blobLen > maxBytes)) { more = true; break; }
      const { blobKey, keyId, project, ...rest } = row;
      const header: PulledChunkHeader = {
        ...rest, v: PROTOCOL_VERSION,
        ...(keyId === null ? {} : { keyId }), ...(project === null ? {} : { project }),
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
        user: { id: caller.userId, name: caller.userName },
        host: { id: caller.hostId, name: caller.hostName },
        spaces: listSpaces(caller.userId),
      };
      return sendJson(res, 200, me);
    }
    if (is('POST', '/v1/login-codes')) {
      const code = randomCode(10);
      db.prepare('DELETE FROM login_codes WHERE expires_at < ?').run(Date.now());
      db.prepare('INSERT INTO login_codes (code_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(sha256(code), caller.userId, Date.now() + LOGIN_CODE_TTL_MS);
      return sendJson(res, 201, { code, expiresInSeconds: LOGIN_CODE_TTL_MS / 1000 });
    }
    if (is('POST', '/v1/teams')) {
      const name = cleanName((await readJson(req))['name'], 'name');
      const id = randomUUID();
      transaction(db, () => {
        db.prepare('INSERT INTO spaces (id, kind, name, owner_id, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(id, 'team', name, caller.userId, now());
        db.prepare('INSERT INTO members (space_id, user_id, role) VALUES (?, ?, ?)').run(id, caller.userId, 'owner');
      });
      return sendJson(res, 201, { id, name });
    }
    if (is('POST', '/v1/teams/join')) {
      const body = await readJson(req);
      const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
      const joined = transaction(db, () => {
        const invite = db.prepare('SELECT space_id, expires_at, used_by FROM invites WHERE code_hash = ?')
          .get(sha256(code)) as { space_id: string; expires_at: number; used_by: string | null } | undefined;
        if (!invite || invite.used_by !== null || invite.expires_at < Date.now()) {
          throw new HttpError(403, 'invite code is wrong, used or expired');
        }
        db.prepare('UPDATE invites SET used_by = ? WHERE code_hash = ?').run(caller.userId, sha256(code));
        db.prepare('INSERT OR IGNORE INTO members (space_id, user_id, role) VALUES (?, ?, ?)')
          .run(invite.space_id, caller.userId, 'member');
        return db.prepare('SELECT id, name FROM spaces WHERE id = ?').get(invite.space_id);
      });
      return sendJson(res, 200, joined);
    }

    const spaceRoute = /^\/v1\/spaces\/([0-9a-f-]{36})\/(invites|push|pull)$/.exec(path);
    if (spaceRoute) {
      const spaceId = spaceRoute[1]!;
      const action = spaceRoute[2]!;
      const membership = requireMember(spaceId, caller);
      if (action === 'invites' && method === 'POST') {
        if (membership.kind !== 'team') throw new HttpError(400, 'only a team can have invites');
        if (membership.role !== 'owner') throw new HttpError(403, 'only the team owner can invite');
        const code = randomCode(16);
        db.prepare('INSERT INTO invites (code_hash, space_id, created_by, expires_at) VALUES (?, ?, ?, ?)')
          .run(sha256(code), spaceId, caller.userId, Date.now() + INVITE_TTL_MS);
        return sendJson(res, 201, { code, expiresInSeconds: INVITE_TTL_MS / 1000 });
      }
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
