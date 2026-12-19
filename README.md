# obelisk-cloud

Sync coding-agent session history across your machines and share it with a team, searchable through [Obelisk](https://github.com/tommy0103/obelisk).

Each machine uploads its Claude Code and Codex transcripts to a small server. Every other machine that may read them downloads them into a local mirror directory and lists that directory in Obelisk's settings. Search, browsing, and the agent skill stay local and unchanged: Obelisk simply sees more history.

Transcripts and file paths are encrypted on your machine before upload. The server stores ciphertext and never holds a key; see [Security](#security) for what it can still see.

## Requirements

- Node.js 24 or newer
- Obelisk CLI 0.4.0 or newer (`npm install --global @obelisk-apps/cli@latest`), the first release that reads several roots per provider

## Use it

```bash
git clone https://github.com/luoling8192/obelisk-cloud && cd obelisk-cloud
npm install && npm link          # puts `obc` on PATH

# first machine
obc register --server https://your-server --name you --secret <registration secret>
obc sync                         # uploads this machine's history

# every other machine of yours
obc login-code                   # on a machine that is signed in; prints a code that carries your key
obc login --server https://your-server --code <code>
obc sync

# keep syncing in the background (systemd on Linux, launchd on macOS)
obc service install

# also sync before every `obelisk` call
obc hook install
```

`obc service install` runs `obc watch` as a service that starts with the machine (or the login session) and restarts if it stops. Run it again to change `--interval` or after moving the `obc` install. The hook syncs only when the `obelisk` that runs is the hook itself: a PATH that lists another Obelisk first, as agent runtimes often do with the Node bin directory, skips it.

`obc status` shows the account, what was uploaded and mirrored, whether the service runs, whether this PATH skips the hook, and whether the installed Obelisk is new enough.

### Teams

```bash
obc team create core
obc team invite core             # prints a one-time code
obc team join <code>             # the teammate runs this
obc share add ~/work/project --team core
obc sync
```

A team sees only the sessions recorded in shared project directories (and below them). Everything else stays in your personal space. `obc exclude add <dir>` keeps a project's sessions on the machine entirely.

### Panel and what AI agents see

```bash
obc ui                           # prints a link with an access token; opens on 127.0.0.1:7787
obc ai list                      # every source and whether agents can read it
obc ai hide team-core-1a2b3c4d/bob@laptop-5e6f7a8b
```

`obc ui` serves a read-only session browser from this machine: every source (this machine, your other machines, teammates), each session as a conversation with tool calls and reasoning folded. It runs locally because only a machine that holds the keys can read the history. It listens on loopback and asks for the token in the printed link once per browser; on a headless server, reach it through an SSH tunnel.

A source is one machine in one space. Its switch in the panel (or `obc ai show | hide`) decides whether Obelisk indexes it, and so whether AI agents can find it. Your own machines are shown by default; teammates' machines, and your own copies in a team, are hidden until you show them. Hiding a source rebuilds Obelisk's index in the background, because Obelisk otherwise keeps sessions of a root that left its settings.

So that an agent does not mistake another machine's history for its own, the hook adds `session.origin` (for example `teammate bob's machine "laptop" (team core)`) to every `obelisk --search` hit from a mirror, and prints one notice line on stderr for `--search` and `--query` while any other source is shown. Run `obc hook install` again after upgrading to get the new hook.

### Send the session index to utree

```bash
obc utree set --endpoint https://api.your-utree --token <utree Agent token>
obc utree status
```

utree shows where each agent session ran and what it is doing, but it cannot read Obelisk Cloud: the server holds ciphertext only. So each machine sends the index of the sessions recorded on it, every time `obc sync` or `obc watch` runs: the machine, the repository and branch, the times, the model and its output tokens, and the last part of what the person and the agent said, with one line per tool call. Reasoning and tool output stay on the machine.

A session is private to the owner of the token unless its project is shared with a team (`obc share add`). An excluded project (`obc exclude add`) is never sent. Only sessions active since `--since` are sent, which defaults to the moment you run `obc utree set`. The index sent to utree is not end-to-end encrypted: the utree workspace stores it readable, like any other text you give it.

The token belongs to one utree member; make one in the utree settings. `OBC_UTREE_TOKEN` can carry it in place of `--token`.

### Where mirrored history shows up

Mirrors live under `~/.obelisk/cloud/mirror/<space>/<user>@<machine>-<id>/`, for example `mirror/team-core-1a2b3c4d/alice@laptop-5e6f7a8b/claude/`. Obelisk reports that path for each mirrored session, which tells you whose history it is.

Obelisk reuses its index for 30 seconds after a build. A search inside that window can miss history that arrived a moment ago, the same as for a local session that was just written.

## Run the server

```bash
DATABASE_URL=postgres://user:pass@host:5432/obelisk OBC_DATA_DIR=/data OBC_REGISTRATION_SECRET=<long random value> PORT=8787 \
  node src/server/main.ts
```

The server keeps its metadata (accounts, machines, teams, which chunks exist) in Postgres through Drizzle ORM, and the encrypted chunk bodies as files under `OBC_DATA_DIR/blobs`. It applies its migrations (`drizzle/`) at start. `Dockerfile` runs it the same way; mount a volume at `/data`. Without `OBC_REGISTRATION_SECRET` anyone who can reach the server can create an account.

Moving a deployment that still has `cloud.sqlite`: start Postgres, then run once, with the old volume mounted,

```bash
DATABASE_URL=postgres://... node scripts/migrate-from-sqlite.ts /data/cloud.sqlite
```

It copies every row with its ids and sequence numbers, so machines keep their tokens and their place in each space, and refuses to write into a database that already has accounts. Chunk bodies stay where they are.

## Security

**What is encrypted.** Each chunk of a transcript, and the path of the file it belongs to, is encrypted with AES-256-GCM on the machine that uploads it. A chunk is bound to its space, machine, file, and position, so the server cannot move it elsewhere or alter it without the receiving client rejecting it. The server refuses unencrypted chunks, and clients refuse to accept them.

**Keys.** An account key is made on the first machine of an account and stays on your machines. Your personal space uses a key derived from it. A team has its own random key; each member keeps a copy on the server encrypted under their own account key.

**How keys travel.** `obc login-code` and `obc team invite` print a code in two parts, `CODE-SECRET`. The server checks the first part. The second part decrypts the key and is never sent to the server. Anyone who has the whole code within its lifetime gets the key, so give a login code to your own machine only and send an invite over a channel you trust.

**What the server still sees.** Account, machine, and team names; who is in which team; which provider a file belongs to; how many files each machine has, their sizes, and when they change.

**What this does not cover.**

- Mirrors on each machine are plain files, as the original transcripts are. A machine that is compromised exposes everything it can read. There is no way yet to revoke a machine's token.
- A person who leaves a team keeps the team key and whatever they downloaded. There is no member removal or key rotation yet.
- Losing every machine of an account loses its key. The server cannot recover it.
- `obc purge` deletes what your account uploaded to a space. Copies already mirrored on other machines stay there.
- The code has had no independent security review.

## Development

```bash
npm run typecheck                                         # client, server and panel
npm test                                                  # server and three simulated machines; in-process Postgres (PGlite)
OBC_TEST_DATABASE_URL=postgres://... npm test             # the same on a real server, plus the concurrency and migration tests
npm run db:generate                                       # after editing src/server/schema.ts: writes the next SQL migration
npm run build                                             # compiles the client and the panel into dist/
OBC_SERVER=... OBC_SECRET=... scripts/acceptance.sh       # live server and the real Obelisk CLI
```

See [docs/design.md](docs/design.md) for how it works and what is deliberately left out.

## License

obelisk-cloud is licensed under the GNU Affero General Public License v3.0 (AGPL-3.0-only), the same license as [Obelisk](https://github.com/tommy0103/obelisk); see [LICENSE](LICENSE).
