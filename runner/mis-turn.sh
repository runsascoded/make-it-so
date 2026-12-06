#!/bin/sh
# One agent turn, detached by the Durable Object (`setsid -f`) so it outlives the `exec` call that started it.
#
#   mis-turn <turn> <model> <claude-session-uuid> new|resume
#
# Reads ~/.mis/system.md (the site's prompt plus make-it-so's rules) and ~/.mis/turn-<turn>.in (one stream-json
# user message, so text and images can interleave). Writes Claude Code's stream-json events to turn-<turn>.out, its
# stderr to turn-<turn>.err, and finally the exit status to turn-<turn>.exit, which the Durable Object polls for.
set -u
turn=$1 model=$2 sid=$3 mode=$4
case "$turn" in *[!0-9]* | '') echo "bad turn: $turn" >&2; exit 2 ;; esac
case "$model" in *[!a-z0-9-]* | '') echo "bad model: $model" >&2; exit 2 ;; esac
case "$sid" in *[!0-9a-f-]* | '') echo "bad session id: $sid" >&2; exit 2 ;; esac
case "$mode" in
  new) continuity="--session-id $sid" ;;
  resume) continuity="--resume $sid" ;;
  *) echo "bad mode: $mode" >&2; exit 2 ;;
esac

mis=$HOME/.mis
cd "$HOME/site" || exit 2
# $continuity is two words on purpose.
# shellcheck disable=SC2086
claude --print --verbose \
  --input-format stream-json --output-format stream-json \
  --dangerously-skip-permissions \
  --disallowedTools WebFetch,WebSearch \
  --model "$model" $continuity \
  --append-system-prompt "$(cat "$mis/system.md")" \
  < "$mis/turn-$turn.in" > "$mis/turn-$turn.out" 2> "$mis/turn-$turn.err"
echo $? > "$mis/turn-$turn.exit.tmp" && mv "$mis/turn-$turn.exit.tmp" "$mis/turn-$turn.exit"
