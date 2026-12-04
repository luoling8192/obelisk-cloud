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

**No daemon.** `obc hook install` replaces the `obelisk` command with a script that downloads for at most 3 seconds, starts an upload in the background, and runs the real Obelisk. `obc watch` exists for machines that should sync without anyone calling Obelisk.

## Left out of the demo

| Left out | What exists for it |
| --- | --- |
| End-to-end encryption | `enc` and `keyId` on every chunk header; clients refuse chunks they cannot decrypt |
| Object storage | Chunk bodies go through a content-addressed `BlobStore` interface with one filesystem implementation |
| Deleting uploaded history, leaving a team, revoking a machine | Nothing yet; needs server routes and a tombstone chunk kind |
| Obelisk memories | Not synced; they are local approvals tied to local file paths |
| Database-backed providers | Need Obelisk to accept several roots for them, or a normalized export |
| Web viewer, share links | Nothing yet |
| Garbage collection of replaced generations | Old chunks stay on disk; pulls already skip them |

## Measured

One machine with 1.4 GB of Claude Code and Codex transcripts in 568 files, against a server on the same host: first sync 16 s, 414 MB stored (zstd, 4 MB chunks); a sync with nothing new 0.3 s.
