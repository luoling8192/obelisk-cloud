import { bigint, bigserial, check, index, integer, pgTable, primaryKey, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';

// The server's metadata. Chunk bodies are files in the blob store; rows only point at them.
// Times that are compared (expiries) are epoch milliseconds; times that are only recorded are ISO text.

export const users = pgTable('users', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  /** Proves which account key a client holds, without revealing it. */
  keyCheck: text('key_check'),
  createdAt: text('created_at').notNull(),
});

export const hosts = pgTable('hosts', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  name: text('name').notNull(),
  createdAt: text('created_at').notNull(),
});

export const tokens = pgTable('tokens', {
  tokenHash: text('token_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  hostId: text('host_id').notNull().references(() => hosts.id),
  createdAt: text('created_at').notNull(),
});

export const loginCodes = pgTable('login_codes', {
  codeHash: text('code_hash').primaryKey(),
  userId: text('user_id').notNull().references(() => users.id),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  wrappedKey: text('wrapped_key'),
});

export const spaces = pgTable('spaces', {
  id: text('id').primaryKey(),
  kind: text('kind', { enum: ['personal', 'team'] }).notNull(),
  name: text('name').notNull(),
  ownerId: text('owner_id').notNull().references(() => users.id),
  createdAt: text('created_at').notNull(),
}, (t) => [check('spaces_kind_check', sql`${t.kind} IN ('personal', 'team')`)]);

export const members = pgTable('members', {
  spaceId: text('space_id').notNull().references(() => spaces.id),
  userId: text('user_id').notNull().references(() => users.id),
  role: text('role', { enum: ['owner', 'member'] }).notNull(),
  /** The team key, encrypted under this member's account key. */
  wrappedKey: text('wrapped_key'),
}, (t) => [
  primaryKey({ columns: [t.spaceId, t.userId] }),
  check('members_role_check', sql`${t.role} IN ('owner', 'member')`),
]);

export const invites = pgTable('invites', {
  codeHash: text('code_hash').primaryKey(),
  spaceId: text('space_id').notNull().references(() => spaces.id),
  createdBy: text('created_by').notNull().references(() => users.id),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  usedBy: text('used_by'),
  wrappedKey: text('wrapped_key'),
});

/** One file of one machine in one space. */
export const streams = pgTable('streams', {
  id: bigserial('id', { mode: 'number' }).primaryKey(),
  spaceId: text('space_id').notNull().references(() => spaces.id),
  hostId: text('host_id').notNull().references(() => hosts.id),
  provider: text('provider').notNull(),
  path: text('path').notNull(),
  gen: integer('gen').notNull(),
  size: bigint('size', { mode: 'number' }).notNull(),
  project: text('project'),
}, (t) => [uniqueIndex('streams_space_host_provider_path').on(t.spaceId, t.hostId, t.provider, t.path)]);

/**
 * One byte range of a stream. `seq` orders a space's chunks for pulls; writes
 * to one space are serialized (see app.ts), so within a space a higher seq
 * never becomes visible before a lower one.
 */
export const chunks = pgTable('chunks', {
  seq: bigserial('seq', { mode: 'number' }).primaryKey(),
  spaceId: text('space_id').notNull(),
  streamId: bigint('stream_id', { mode: 'number' }).notNull().references(() => streams.id),
  gen: integer('gen').notNull(),
  offset: bigint('offset', { mode: 'number' }).notNull(),
  rawLen: integer('raw_len').notNull(),
  codec: text('codec').notNull(),
  enc: text('enc').notNull(),
  keyId: text('key_id'),
  meta: text('meta'),
  blobKey: text('blob_key').notNull(),
  blobLen: integer('blob_len').notNull(),
  createdAt: text('created_at').notNull(),
}, (t) => [
  index('idx_chunks_space_seq').on(t.spaceId, t.seq),
  index('idx_chunks_stream').on(t.streamId, t.gen),
  index('idx_chunks_blob_key').on(t.blobKey),
]);
