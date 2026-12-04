#!/usr/bin/env bash
# Acceptance run against a live server with the real Obelisk CLI.
# Three throwaway "machines" (separate HOME directories) of two accounts sync
# through the server, then Obelisk on each machine must find the others' history.
#
#   OBC_SERVER=https://... OBC_SECRET=... scripts/acceptance.sh
#
# Needs Node 24+ and `obelisk` 0.4.0+ on PATH. Leaves two accounts named e2e-* on the server.
set -euo pipefail

: "${OBC_SERVER:?set OBC_SERVER}"
: "${OBC_SECRET:?set OBC_SECRET}"
REPO=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
RUN=$(date +%s)
OBELISK=$(command -v obelisk)

obc() { local home=$1; shift; HOME="$WORK/$home" OBELISK_HOME="$WORK/$home/.obelisk" node --disable-warning=ExperimentalWarning "$REPO/src/client/cli.ts" "$@"; }
search() { local home=$1; shift; HOME="$WORK/$home" OBELISK_HOME="$WORK/$home/.obelisk" "$OBELISK" --search "$@"; }

# One Claude Code session with a question and an answer, in the on-disk transcript format.
transcript() { # home cwd session keyword
  local dir="$WORK/$1/.claude/projects/$(printf %s "$2" | sed 's/[^A-Za-z0-9]/-/g')"
  mkdir -p "$dir" "$WORK/$1/.obelisk"
  node -e '
    const [cwd, sessionId, keyword] = process.argv.slice(1);
    const base = { sessionId, cwd, version: "2.1.300", gitBranch: "main", userType: "external", isSidechain: false };
    const u = crypto.randomUUID(), a = crypto.randomUUID();
    const t = Date.now();
    console.log(JSON.stringify({ ...base, type: "user", uuid: u, parentUuid: null, timestamp: new Date(t).toISOString(),
      message: { role: "user", content: `How do we deploy the ${keyword} service?` } }));
    console.log(JSON.stringify({ ...base, type: "assistant", uuid: a, parentUuid: u, timestamp: new Date(t + 1000).toISOString(),
      message: { id: "msg_" + a.slice(0, 8), type: "message", role: "assistant", model: "claude-opus-4-5",
        content: [{ type: "text", text: `Deploy ${keyword} with the blue-green script, then watch the canary for ten minutes.` }],
        stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 20 } } }));
  ' "$2" "$3" "$4" > "$dir/$3.jsonl"
}

# The output is captured first: piping into `grep -q` under pipefail fails when grep exits before the writer.
found() { local home=$1 out; out=$(search "$home" "$2" --limit 5); case "$out" in *"$2"*) return 0 ;; *) return 1 ;; esac; }
expect_hit() { # home keyword description
  if found "$1" "$2"; then echo "PASS  $3"; else echo "FAIL  $3"; FAILED=1; fi
}
expect_miss() {
  if found "$1" "$2"; then echo "FAIL  $3"; FAILED=1; else echo "PASS  $3"; fi
}
FAILED=0

echo "obelisk $("$OBELISK" --version), node $(node --version), server $OBC_SERVER"
transcript laptop  /work/alpha  "$(node -e 'console.log(crypto.randomUUID())')" "zebrafinch$RUN"
transcript laptop  /work/secret "$(node -e 'console.log(crypto.randomUUID())')" "quokkavault$RUN"
transcript desktop /work/beta   "$(node -e 'console.log(crypto.randomUUID())')" "narwhalgate$RUN"
transcript bob     /srv/gamma   "$(node -e 'console.log(crypto.randomUUID())')" "ocelotforge$RUN"

obc laptop register --server "$OBC_SERVER" --name "e2e-alice-$RUN" --host-name laptop --secret "$OBC_SECRET"
CODE=$(obc laptop login-code | head -1)
obc desktop login --server "$OBC_SERVER" --code "$CODE" --host-name desktop
obc bob register --server "$OBC_SERVER" --name "e2e-bob-$RUN" --host-name bob-laptop --secret "$OBC_SECRET"

obc laptop team create "e2e-team-$RUN"
INVITE=$(obc laptop team invite "e2e-team-$RUN" | head -1)
obc bob team join "$INVITE"
obc laptop share add /work/alpha --team "e2e-team-$RUN"
obc bob share add /srv/gamma --team "e2e-team-$RUN"

for home in laptop desktop bob laptop desktop bob; do obc "$home" sync; done
obc desktop status

echo "--- what Obelisk finds on each machine"
expect_hit  desktop "zebrafinch$RUN"  "own second machine finds the laptop's shared project"
expect_hit  desktop "quokkavault$RUN" "own second machine finds the laptop's unshared project"
expect_hit  laptop  "narwhalgate$RUN" "the laptop finds the desktop's history"
expect_hit  bob     "zebrafinch$RUN"  "a teammate finds the shared project"
expect_miss bob     "quokkavault$RUN" "a teammate does not find the unshared project"
expect_miss bob     "narwhalgate$RUN" "a teammate does not find another unshared project"
expect_hit  laptop  "ocelotforge$RUN" "the owner finds the teammate's shared project"
expect_hit  bob     "ocelotforge$RUN" "a machine still finds its own history"

echo "--- the obelisk hook syncs before a search"
mkdir -p "$WORK/bin" && ln -s "$OBELISK" "$WORK/bin/obelisk"
obc desktop hook install --path "$WORK/bin/obelisk"
transcript laptop /work/alpha "$(node -e 'console.log(crypto.randomUUID())')" "heronlatch$RUN"
obc laptop sync
# Obelisk reuses its index for 30 seconds after a build, and the hook skips a
# download when one ran in the last 15 seconds; wait out both.
sleep 31
OBELISK="$WORK/bin/obelisk" expect_hit desktop "heronlatch$RUN" "a search through the hook finds history uploaded a moment ago"
[ "$FAILED" = 0 ] || { echo "--- hook log"; cat "$WORK/desktop/.obelisk/cloud/hook.log" || true; cat "$WORK/bin/obelisk"; obc desktop status; }
obc desktop hook uninstall
[ -L "$WORK/bin/obelisk" ] && echo "PASS  uninstalling the hook restores the original command" || { echo "FAIL  hook uninstall"; FAILED=1; }

[ "$FAILED" = 0 ] && echo "ACCEPTANCE: PASSED" || { echo "ACCEPTANCE: FAILED"; exit 1; }
