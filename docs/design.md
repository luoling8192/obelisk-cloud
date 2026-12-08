# Design

## Goal

Search and read all of your session history from any of your machines, and share chosen projects' history with a team, without changing how Obelisk is used.

Continuing a session on another machine is not a goal.

## Decisions

**Sync the raw transcripts, not Obelisk's index.** The index is derived data that Obelisk rebuilds; the transcripts are the source. A mirror of the files means Obelisk's own parsers read remote history, parser fixes apply to it on the next rebuild, and the server never depends on Obelisk's schema.

**No change to Obelisk.** Since 0.4.0 Obelisk accepts a list of roots for Claude Code and Codex in `settings.json` (`providerRoots`). The client adds one mirror root per (space, machine) and keeps every other setting. Database-backed providers (OpenCode, Kiro, and others) accept one root only and are not synced yet.

**A stream is one file of one machine in one space.** Its content arrives as chunks `(gen, offset, bytes)`. Transcripts are append-only in practice, so a sync sends the bytes after the last uploaded offset. When the file was rewritten, the client starts a new generation at offset 0 and receivers replace their copy. The client detects a rewrite by a shorter file or a changed hash of the last bytes it uploaded. Only complete lines are uploaded.

**The server orders chunks, clients keep a cursor.** Each chunk gets a sequence number. A client asks for everything in a space after its cursor, skipping its own machine. Pushes are idempotent: a chunk the server already holds is accepted and ignored, and a chunk that does not fit returns the server's `(gen, size)` so the client resumes or restarts. Losing the client's state file or a mirror file is repaired by the next sync.

**A space is the unit of access.** A personal space belongs to one account; a team space has members. Sharing a project means uploading its streams to the team space as well. This costs storage for shared projects and keeps the model ready for per-space encryption keys, where a team's copy must be encrypted with the team's key anyway.

**Which project a transcript belongs to is read from the transcript** (`cwd`), not guessed from directory names. A file whose project is unknown syncs to the owner's machines and is never shared.

**Postgres for metadata, files for chunk bodies.** The server started on SQLite. It moved to Postgres, through Drizzle ORM with SQL migrations, so it can run more than one instance and use a managed database's backups. Writes to one space take a transaction-scoped advisory lock: chunk numbers come from one sequence, and without the lock two pushes could commit in the opposite order of their numbers, letting a puller's cursor pass a chunk it never received. A pull reads the space's newest number before its rows and never advances the cursor beyond it, for the same reason. Login codes and invites are claimed by a single `DELETE`/`UPDATE ... RETURNING`, so each works once under concurrent use.

**End-to-end encryption.** The server is treated as storage that may be read or tampered with. A space key encrypts chunk bodies (AES-256-GCM, random nonce, compressed first) and, separately, each file's path; the server knows a file only by a keyed hash of its path. The additional data of a chunk is its space, machine, provider, file name hash, generation, offset, length, and codec, so a chunk decrypts only in the place it was written for. Receivers also check that the decrypted path hashes to the file name the server gave and that it stays inside the mirror, because any member of a space can encrypt arbitrary content. Keys are derived or wrapped as follows: the personal space key comes from the account key by HKDF; a team key is random and stored per member, wrapped under that member's account key; login and invite codes carry a 128-bit secret that wraps the key in transit and never reaches the server. Node's built-in crypto provides every primitive, so the client still has no dependencies.

**No daemon.** `obc hook install` replaces the `obelisk` command with a script that downloads for at most 3 seconds, starts an upload in the background, and runs the real Obelisk. `obc watch` exists for machines that should sync without anyone calling Obelisk.

## Left out of the demo

| Left out | What exists for it |
| --- | --- |
| Object storage | Chunk bodies go through a content-addressed `BlobStore` interface with one filesystem implementation; the next step for running several instances |
| Leaving a team, removing a member, rotating a team key, revoking a machine | Nothing yet. `obc purge` deletes an account's own uploads from a space; mirrors on other machines keep their copies until a tombstone chunk kind exists |
| Obelisk memories | Not synced; they are local approvals tied to local file paths |
| Database-backed providers | Need Obelisk to accept several roots for them, or a normalized export |
| Hosted web viewer, share links | `obc ui` is a local viewer; a hosted one would need keys in the browser |
| Garbage collection of replaced generations | Old chunks stay on disk; pulls already skip them |

## Measured

One machine with 1.4 GB of Claude Code and Codex transcripts in 568 files, against a server on the same host: first sync 16 s, 414 MB stored (zstd, 4 MB chunks); a sync with nothing new 0.3 s. Encrypted, from the same machine to the Railway deployment: 1.4 GB in 33 s.
