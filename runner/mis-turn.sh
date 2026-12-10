#!/bin/sh
# One agent turn, detached by the Durable Object (`setsid -f`) so it outlives the `exec` call that started it.
#
#   mis-turn <run> <model> <claude-session-uuid> new|resume
#
# <run> is the turn (`3`), or the turn and a fix after a failed check (`3-1`; `runName` in `src/runner/core.ts`).
# Reads ~/.mis/system.md (the site's prompt plus make-it-so's rules) and ~/.mis/turn-<run>.in (one stream-json
# user message, so text and images can interleave). Writes Claude Code's stream-json events to turn-<run>.out, its
# stderr to turn-<run>.err, and finally the exit status to turn-<run>.exit, which the Durable Object polls for.
set -u
run=$1 model=$2 sid=$3 mode=$4
case "$run" in *[!0-9-]* | '') echo "bad run: $run" >&2; exit 2 ;; esac
case "$model" in *[!a-z0-9-]* | '') echo "bad model: $model" >&2; exit 2 ;; esac
case "$sid" in *[!0-9a-f-]* | '') echo "bad session id: $sid" >&2; exit 2 ;; esac
case "$mode" in
  new) continuity="--session-id $sid" ;;
  resume) continuity="--resume $sid" ;;
  *) echo "bad mode: $mode" >&2; exit 2 ;;
esac

mis=$HOME/.mis
cd "$HOME/site" || exit 2
# Outlive `mis-stop`'s signal, to write the exit status. (A handler, unlike ignoring it, isn't inherited by claude.)
trap : TERM
# $continuity is two words on purpose.
# shellcheck disable=SC2086
claude --print --verbose \
  --input-format stream-json --output-format stream-json \
  --dangerously-skip-permissions \
  --disallowedTools WebFetch,WebSearch \
  --model "$model" $continuity \
  --append-system-prompt "$(cat "$mis/system.md")" \
  < "$mis/turn-$run.in" > "$mis/turn-$run.out" 2> "$mis/turn-$run.err"
echo $? > "$mis/turn-$run.exit.tmp" && mv "$mis/turn-$run.exit.tmp" "$mis/turn-$run.exit"
