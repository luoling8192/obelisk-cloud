import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { and, asc, eq, gt, inArray, isNull, lt, lte, max, ne, sql } from 'drizzle-orm';

import { decodeFrames, encodeFrame } from '../protocol/frames.ts';
import { isSafeRelativePath } from '../protocol/paths.ts';
import { PROTOCOL_VERSION } from '../protocol/types.ts';
import type {
  AuthResponse, ChunkHeader, MeResponse, PulledChunkHeader, PushResult, SpaceInfo,
} from '../protocol/types.ts';
import type { BlobStore } from './blobstore.ts';
import { blobKeyOf } from './blobstore.ts';
import type { Database, Tx } from './db.ts';
import { chunks, hosts, invites, loginCodes, members, spaces, streams, tokens, users } from './schema.ts';

const MAX_JSON_BYTES = 64 * 1024;
const MAX_PUSH_BYTES = 64 * 1024 * 1024;
const MAX_CHUNK_BYTES = 16 * 1024 * 1024;
const DEFAULT_PULL_BYTES = 16 * 1024 * 1024;
const MAX_PULL_CHUNKS = 2000;
const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface AppOptions {
  db: Database;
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
  /**
   * Serializes writes to one space until the transaction ends. Chunk sequence
   * numbers come from one Postgres sequence, and two transactions can commit
   * in the opposite order of the numbers they drew; a puller that had already
   * moved its cursor past the later number would then never see the earlier
   * chunk. Holding this lock while a chunk is numbered and committed makes a
   * space's numbers visible in order.
   */
  const lockSpace = (tx: Tx, spaceId: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${spaceId}, 0))`);
  /**
   * Bodies are shared by content across spaces, so one file can be referenced
   * from several spaces. A push holds this lock from storing the file until its
   * row commits, and reclaiming checks for rows and deletes the file under it,
   * so a file is never removed while a push that reuses it is in flight.
   * Lock order is always space, then blob.
   */
  const lockBlob = (tx: Tx, key: string) => tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'blob:' + key}, 0))`);

  async function issueToken(tx: Tx, userId: string, hostId: string, hostName: string): Promise<string> {
    // Create the host if it is new, then read it locked: two logins with one host id cannot both claim it.
    await tx.insert(hosts).values({ id: hostId, userId, name: hostName, createdAt: now() }).onConflictDoNothing();
    const [owner] = await tx.select({ userId: hosts.userId }).from(hosts).where(eq(hosts.id, hostId)).for('update');
    if (!owner || owner.userId !== userId) throw new HttpError(409, 'this host id belongs to another account');
    await tx.update(hosts).set({ name: hostName }).where(eq(hosts.id, hostId));
    const token = `obc_${randomBytes(32).toString('hex')}`;
    await tx.insert(tokens).values({ tokenHash: sha256(token), userId, hostId, createdAt: now() });
    return token;
  }

  async function authenticate(req: IncomingMessage): Promise<Caller> {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) throw new HttpError(401, 'missing bearer token');
    const [row] = await db.select({ userId: users.id, userName: users.name, hostId: hosts.id, hostName: hosts.name })
      .from(tokens).innerJoin(users, eq(users.id, tokens.userId)).innerJoin(hosts, eq(hosts.id, tokens.hostId))
      .where(eq(tokens.tokenHash, sha256(token)));
    if (!row) throw new HttpError(401, 'invalid token');
    return row;
  }

  async function requireMember(spaceId: string, caller: Caller): Promise<{ kind: 'personal' | 'team'; role: 'owner' | 'member' }> {
    const [row] = await db.select({ kind: spaces.kind, role: members.role })
      .from(members).innerJoin(spaces, eq(spaces.id, members.spaceId))
      .where(and(eq(members.spaceId, spaceId), eq(members.userId, caller.userId)));
    // Same answer for "no such space" and "not a member", so ids cannot be probed.
    if (!row) throw new HttpError(404, 'space not found');
    return row;
  }

  async function listSpaces(userId: string): Promise<SpaceInfo[]> {
    const mine = await db.select({ id: spaces.id, kind: spaces.kind, name: spaces.name, role: members.role, wrappedKey: members.wrappedKey })
      .from(members).innerJoin(spaces, eq(spaces.id, members.spaceId))
      .where(eq(members.userId, userId)).orderBy(asc(spaces.kind), asc(spaces.name));
    if (mine.length === 0) return [];
    const everyone = await db.select({ spaceId: members.spaceId, userName: users.name, role: members.role })
      .from(members).innerJoin(users, eq(users.id, members.userId))
      .where(inArray(members.spaceId, mine.map((space) => space.id))).orderBy(asc(users.name));
    return mine.map(({ wrappedKey, ...space }) => ({
      ...space, ...(wrappedKey === null ? {} : { wrappedKey }),
      members: everyone.filter((m) => m.spaceId === space.id).map(({ userName, role }) => ({ userName, role })),
    }));
  }

  async function register(body: Record<string, unknown>): Promise<AuthResponse> {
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
    return db.transaction(async (tx) => {
      const userId = randomUUID();
      const spaceId = randomUUID();
      const created = await tx.insert(users).values({ id: userId, name, keyCheck: check, createdAt: now() })
        .onConflictDoNothing({ target: users.name }).returning({ id: users.id });
      if (created.length === 0) throw new HttpError(409, `the name "${name}" is taken`);
      await tx.insert(spaces).values({ id: spaceId, kind: 'personal', name: 'personal', ownerId: userId, createdAt: now() });
      await tx.insert(members).values({ spaceId, userId, role: 'owner' });
      return { token: await issueToken(tx, userId, hostId, hostName), user: { id: userId, name }, personalSpaceId: spaceId, keyCheck: check };
    });
  }

  async function login(body: Record<string, unknown>): Promise<AuthResponse> {
    const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
    const hostName = cleanName(body['hostName'], 'hostName');
    const hostId = cleanHostId(body['hostId']);
    return db.transaction(async (tx) => {
      // Deleting and reading in one statement makes a code work once, even for two logins at the same moment.
      const [row] = await tx.delete(loginCodes).where(eq(loginCodes.codeHash, sha256(code)))
        .returning({ userId: loginCodes.userId, expiresAt: loginCodes.expiresAt, wrappedKey: loginCodes.wrappedKey });
      if (!row || row.expiresAt < Date.now()) throw new HttpError(403, 'login code is wrong or expired');
      const [user] = await tx.select({ id: users.id, name: users.name, keyCheck: users.keyCheck }).from(users).where(eq(users.id, row.userId));
      const [space] = await tx.select({ id: spaces.id }).from(spaces).where(and(eq(spaces.ownerId, row.userId), eq(spaces.kind, 'personal')));
      if (!user || !space) throw new HttpError(500, 'account is incomplete');
      return {
        token: await issueToken(tx, user.id, hostId, hostName), user: { id: user.id, name: user.name }, personalSpaceId: space.id,
        keyCheck: user.keyCheck, ...(row.wrappedKey === null ? {} : { wrappedKey: row.wrappedKey }),
      };
    });
  }

  function checkHeader(header: ChunkHeader, body: Buffer): string | null {
    if (header.v !== PROTOCOL_VERSION) return `unsupported protocol version ${String(header.v)}`;
    if (header.provider !== 'claude' && header.provider !== 'codex') return 'unknown provider';
    if (!isSafeRelativePath(header.path)) return 'unsafe path';
    if (header.codec !== 'zstd' && header.codec !== 'none') return 'unknown codec';
    if (header.enc !== 'none' && header.enc !== 'aes-256-gcm') return 'unknown encryption';
    if (header.enc === 'none') {
      if (!allowPlaintext) return 'this server accepts end-to-end encrypted chunks only';
    } else if (!/^[0-9a-f]{64}$/.test(header.path) || typeof header.meta !== 'string' || header.meta.length > 4096
      || typeof header.keyId !== 'string' || !/^[0-9a-f]{16}$/.test(header.keyId)) {
      return 'an encrypted chunk needs an opaque path, meta and keyId';
    }
    if (![header.gen, header.offset, header.rawLen].every((n) => Number.isSafeInteger(n) && n >= 0) || header.gen < 1) {
      return 'invalid gen, offset or rawLen';
    }
    if (body.byteLength > MAX_CHUNK_BYTES || header.rawLen > MAX_CHUNK_BYTES) return 'chunk too large';
    return null;
  }

  async function push(spaceId: string, caller: Caller, payload: Buffer): Promise<PushResult[]> {
    const results: PushResult[] = [];
    for (const { header, body } of decodeFrames<ChunkHeader>(payload)) {
      const error = checkHeader(header, body);
      if (error) { results.push({ ok: false, error }); continue; }
      results.push(await db.transaction(async (tx): Promise<PushResult> => {
        await lockSpace(tx, spaceId);
        const where = and(eq(streams.spaceId, spaceId), eq(streams.hostId, caller.hostId),
          eq(streams.provider, header.provider), eq(streams.path, header.path));
        const [stream] = await tx.select({ id: streams.id, gen: streams.gen, size: streams.size }).from(streams).where(where).for('update');
        if (stream && header.gen === stream.gen && header.offset + header.rawLen <= stream.size) return { ok: true, seq: null };
        const appends = stream !== undefined && header.gen === stream.gen && header.offset === stream.size;
        const restarts = header.offset === 0 && (stream === undefined || header.gen > stream.gen);
        if (!appends && !restarts) return { ok: false, conflict: { gen: stream?.gen ?? 0, size: stream?.size ?? 0 } };
        await lockBlob(tx, blobKeyOf(body));
        const blobKey = blobs.put(body);
        const size = header.offset + header.rawLen;
        let streamId: number;
        if (stream) {
          streamId = stream.id;
          await tx.update(streams).set({ gen: header.gen, size }).where(eq(streams.id, stream.id));
        } else {
          const [created] = await tx.insert(streams).values({
            spaceId, hostId: caller.hostId, provider: header.provider, path: header.path, gen: header.gen, size,
          }).returning({ id: streams.id });
          streamId = created!.id;
        }
        const [chunk] = await tx.insert(chunks).values({
          spaceId, streamId, gen: header.gen, offset: header.offset, rawLen: header.rawLen, codec: header.codec, enc: header.enc,
          keyId: header.keyId ?? null, meta: header.meta ?? null, blobKey, blobLen: body.byteLength, createdAt: now(),
        }).returning({ seq: chunks.seq });
        return { ok: true, seq: chunk!.seq };
      }));
    }
    return results;
  }

  async function pull(spaceId: string, caller: Caller, kind: 'personal' | 'team', after: number, maxBytes: number) {
    // Read the space's newest number first and pull only up to it. Reading it afterwards
    // would let a chunk committed in between raise the cursor past a chunk this page never had.
    const [head] = await db.select({ seq: max(chunks.seq) }).from(chunks).where(eq(chunks.spaceId, spaceId));
    const upTo = Number(head?.seq ?? 0);
    // A machine never needs its own chunks back. In a team space the caller's
    // other machines are skipped too: their history arrives through the personal space.
    const rows = await db.select({
      seq: chunks.seq, gen: chunks.gen, offset: chunks.offset, rawLen: chunks.rawLen, codec: chunks.codec, enc: chunks.enc,
      keyId: chunks.keyId, meta: chunks.meta, blobKey: chunks.blobKey, blobLen: chunks.blobLen,
      provider: streams.provider, path: streams.path, hostId: hosts.id, hostName: hosts.name, userName: users.name,
    }).from(chunks)
      .innerJoin(streams, eq(streams.id, chunks.streamId))
      .innerJoin(hosts, eq(hosts.id, streams.hostId))
      .innerJoin(users, eq(users.id, hosts.userId))
      .where(and(
        eq(chunks.spaceId, spaceId), gt(chunks.seq, after), lte(chunks.seq, upTo), eq(chunks.gen, streams.gen), ne(hosts.id, caller.hostId),
        ...(kind === 'personal' ? [] : [ne(hosts.userId, caller.userId)]),
      ))
      .orderBy(asc(chunks.seq)).limit(MAX_PULL_CHUNKS + 1);
    const parts: Buffer[] = [];
    let bytes = 0;
    let cursor = after;
    let more = false;
    for (const [index, row] of rows.entries()) {
      if (index >= MAX_PULL_CHUNKS || (parts.length > 0 && bytes + row.blobLen > maxBytes)) { more = true; break; }
      const { blobKey, keyId, meta, codec, enc, provider, ...rest } = row;
      const header: PulledChunkHeader = {
        ...rest, v: PROTOCOL_VERSION,
        codec: codec as ChunkHeader['codec'], enc: enc as ChunkHeader['enc'], provider: provider as ChunkHeader['provider'],
        ...(keyId === null ? {} : { keyId }), ...(meta === null ? {} : { meta }),
      };
      parts.push(encodeFrame(header, blobs.get(blobKey)));
      bytes += row.blobLen;
      cursor = row.seq;
    }
    // Skip past chunks the caller does not receive (its own, replaced generations), so it does not ask for them again.
    if (!more) cursor = Math.max(cursor, upTo);
    return { body: Buffer.concat(parts), cursor, more };
  }

  /** Removes everything the caller's account uploaded to a space, from all of its machines. */
  async function purge(spaceId: string, caller: Caller): Promise<{ streams: number; chunks: number }> {
    const removed = await db.transaction(async (tx) => {
      await lockSpace(tx, spaceId);
      const ids = (await tx.select({ id: streams.id }).from(streams).innerJoin(hosts, eq(hosts.id, streams.hostId))
        .where(and(eq(streams.spaceId, spaceId), eq(hosts.userId, caller.userId)))).map((row) => row.id);
      if (ids.length === 0) return { streams: 0, chunks: 0, orphans: [] as string[] };
      const gone = await tx.delete(chunks).where(inArray(chunks.streamId, ids)).returning({ blobKey: chunks.blobKey });
      await tx.delete(streams).where(inArray(streams.id, ids));
      return { streams: ids.length, chunks: gone.length, keys: [...new Set(gone.map((row) => row.blobKey))] };
    });
    // Reclaim each file the deleted rows pointed at, one at a time under its lock: check that no row
    // uses it, then delete it. A crash in between leaves an unreferenced file, never a dangling row.
    for (const key of removed.keys) {
      await db.transaction(async (tx) => {
        await lockBlob(tx, key);
        const [used] = await tx.select({ seq: chunks.seq }).from(chunks).where(eq(chunks.blobKey, key)).limit(1);
        if (!used) blobs.delete(key);
      });
    }
    return { streams: removed.streams, chunks: removed.chunks };
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';
    const is = (m: string, p: string) => method === m && path === p;

    if (is('GET', '/healthz') || is('GET', '/')) return sendJson(res, 200, { ok: true, service: 'obelisk-cloud', protocol: PROTOCOL_VERSION });
    if (is('POST', '/v1/register')) return sendJson(res, 201, await register(await readJson(req)));
    if (is('POST', '/v1/login')) return sendJson(res, 200, await login(await readJson(req)));

    const caller = await authenticate(req);

    if (is('GET', '/v1/me')) {
      const me: MeResponse = {
        user: {
          id: caller.userId, name: caller.userName,
          keyCheck: (await db.select({ keyCheck: users.keyCheck }).from(users).where(eq(users.id, caller.userId)))[0]?.keyCheck ?? null,
        },
        host: { id: caller.hostId, name: caller.hostName },
        spaces: await listSpaces(caller.userId),
      };
      return sendJson(res, 200, me);
    }
    if (is('POST', '/v1/key-check')) {
      // For an account made before encryption existed: its first upgraded machine sets the check, once.
      const check = cleanKeyCheck((await readJson(req))['keyCheck']);
      const changed = await db.update(users).set({ keyCheck: check })
        .where(and(eq(users.id, caller.userId), isNull(users.keyCheck))).returning({ id: users.id });
      if (changed.length === 0) throw new HttpError(409, 'this account already has an encryption key');
      return sendJson(res, 200, { keyCheck: check });
    }
    if (is('POST', '/v1/login-codes')) {
      const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
      const code = randomCode(10);
      await db.delete(loginCodes).where(lt(loginCodes.expiresAt, Date.now()));
      await db.insert(loginCodes).values({ codeHash: sha256(code), userId: caller.userId, expiresAt: Date.now() + LOGIN_CODE_TTL_MS, wrappedKey });
      return sendJson(res, 201, { code, expiresInSeconds: LOGIN_CODE_TTL_MS / 1000 });
    }
    if (is('POST', '/v1/teams')) {
      const body = await readJson(req);
      const name = cleanName(body['name'], 'name');
      const id = cleanHostId(body['id']);
      const wrappedKey = cleanWrapped(body['wrappedKey'], 'wrappedKey');
      await db.transaction(async (tx) => {
        const created = await tx.insert(spaces).values({ id, kind: 'team', name, ownerId: caller.userId, createdAt: now() })
          .onConflictDoNothing().returning({ id: spaces.id });
        if (created.length === 0) throw new HttpError(409, 'team id is taken');
        await tx.insert(members).values({ spaceId: id, userId: caller.userId, role: 'owner', wrappedKey });
      });
      return sendJson(res, 201, { id, name });
    }
    if (is('POST', '/v1/teams/join')) {
      const body = await readJson(req);
      const code = typeof body['code'] === 'string' ? body['code'].trim().toUpperCase() : '';
      const joined = await db.transaction(async (tx) => {
        // Claiming and checking in one statement makes an invite work once, even for two joins at the same moment.
        const [invite] = await tx.update(invites).set({ usedBy: caller.userId })
          .where(and(eq(invites.codeHash, sha256(code)), isNull(invites.usedBy), gt(invites.expiresAt, Date.now())))
          .returning({ spaceId: invites.spaceId, wrappedKey: invites.wrappedKey });
        if (!invite) throw new HttpError(403, 'invite code is wrong, used or expired');
        await tx.insert(members).values({ spaceId: invite.spaceId, userId: caller.userId, role: 'member' }).onConflictDoNothing();
        const [space] = await tx.select({ id: spaces.id, name: spaces.name }).from(spaces).where(eq(spaces.id, invite.spaceId));
        return { ...space!, wrappedKey: invite.wrappedKey };
      });
      return sendJson(res, 200, joined);
    }

    const spaceRoute = /^\/v1\/spaces\/([0-9a-f-]{36})\/(invites|push|pull|my-key|purge)$/.exec(path);
    if (spaceRoute) {
      const spaceId = spaceRoute[1]!;
      const action = spaceRoute[2]!;
      const membership = await requireMember(spaceId, caller);
      if (action === 'invites' && method === 'POST') {
        if (membership.kind !== 'team') throw new HttpError(400, 'only a team can have invites');
        if (membership.role !== 'owner') throw new HttpError(403, 'only the team owner can invite');
        const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
        const code = randomCode(16);
        await db.insert(invites).values({ codeHash: sha256(code), spaceId, createdBy: caller.userId, expiresAt: Date.now() + INVITE_TTL_MS, wrappedKey });
        return sendJson(res, 201, { code, expiresInSeconds: INVITE_TTL_MS / 1000 });
      }
      if (action === 'my-key' && method === 'PUT') {
        // A member keeps the team key on the server encrypted for their own account, so their other machines can read it.
        const wrappedKey = cleanWrapped((await readJson(req))['wrappedKey'], 'wrappedKey');
        await db.update(members).set({ wrappedKey }).where(and(eq(members.spaceId, spaceId), eq(members.userId, caller.userId)));
        return sendJson(res, 200, { ok: true });
      }
      if (action === 'purge' && method === 'POST') return sendJson(res, 200, await purge(spaceId, caller));
      if (action === 'push' && method === 'POST') {
        return sendJson(res, 200, { results: await push(spaceId, caller, await readBody(req, MAX_PUSH_BYTES)) });
      }
      if (action === 'pull' && method === 'GET') {
        const after = Number(url.searchParams.get('after') ?? '0');
        const maxBytes = Number(url.searchParams.get('maxBytes') ?? DEFAULT_PULL_BYTES);
        if (!Number.isSafeInteger(after) || after < 0) throw new HttpError(400, 'after must be a non-negative integer');
        if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new HttpError(400, 'maxBytes must be a positive integer');
        const result = await pull(spaceId, caller, membership.kind, after, Math.min(maxBytes, MAX_PUSH_BYTES));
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
