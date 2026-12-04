# obelisk-cloud

Sync coding-agent session history across your machines and share it with a team, searchable through [Obelisk](https://github.com/tommy0103/obelisk).

Each machine uploads its Claude Code and Codex transcripts to a small server. Every other machine that may read them downloads them into a local mirror directory and lists that directory in Obelisk's settings. Search, browsing, and the agent skill stay local and unchanged: Obelisk simply sees more history.

This is a demo. Transcripts are stored on the server **unencrypted**; run the server yourself and read [Security](#security) first.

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
obc login-code                   # on a machine that is signed in; prints a code
obc login --server https://your-server --code <code>
obc sync

# sync before every `obelisk` call, with no daemon
obc hook install
```

`obc status` shows the account, what was uploaded and mirrored, and whether the installed Obelisk is new enough.

### Teams

```bash
obc team create core
obc team invite core             # prints a one-time code
obc team join <code>             # the teammate runs this
obc share add ~/work/project --team core
obc sync
```

A team sees only the sessions recorded in shared project directories (and below them). Everything else stays in your personal space. `obc exclude add <dir>` keeps a project's sessions on the machine entirely.

### Where mirrored history shows up

Mirrors live under `~/.obelisk/cloud/mirror/<space>/<user>@<machine>-<id>/`, for example `mirror/team-core-1a2b3c4d/alice@laptop-5e6f7a8b/claude/`. Obelisk reports that path for each mirrored session, which tells you whose history it is.

Obelisk reuses its index for 30 seconds after a build. A plain `obelisk --search` inside that window does not see history that arrived a moment ago; the skill's `--query` and `--search --nonce` calls refresh first.

## Run the server

```bash
OBC_DATA_DIR=/data OBC_REGISTRATION_SECRET=<long random value> PORT=8787 node src/server/main.ts
```

The server has no dependencies and no build step. `Dockerfile` runs it the same way; mount a volume at `/data`. Without `OBC_REGISTRATION_SECRET` anyone who can reach the server can create an account.

## Security

- The server stores transcripts as they are. Transcripts routinely contain tokens, environment variables, and private code. Whoever runs the server, or reads its volume, can read all of it.
- Access is by bearer token per machine. A personal space is readable by its owner only; a team space by its members.
- Removing a share or leaving a project out later does not delete what was already uploaded.
- The wire format already carries an encryption field and a key id per chunk, so end-to-end encryption can be added without a new protocol. It is not implemented.

## Development

```bash
npm run typecheck
npm test                                                  # server and three simulated machines in one process
OBC_SERVER=... OBC_SECRET=... scripts/acceptance.sh       # live server and the real Obelisk CLI
```

See [docs/design.md](docs/design.md) for how it works and what is deliberately left out.
