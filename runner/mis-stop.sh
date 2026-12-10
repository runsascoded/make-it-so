#!/bin/sh
# Stop a running agent turn or check, for a member who asked:
#
#   mis-stop turn-<run>|check-<name>
#
# Ends every process the `agent` user runs, not just the run's own process group: Claude Code starts its tools'
# commands in groups of their own, and nothing of the agent's should outlive a stop. They get 10 seconds to end by
# themselves (Claude Code saves its conversation), then are killed. `mis-turn` and `mis-check` outlive the first
# signal to write the run's exit file, which the Durable Object polls for; if they couldn't, this does.
# A run that has already ended is left as it is.
set -u
name=$1
case "$name" in turn-*[!0-9-]* | check-*[!0-9-]*) echo "bad run: $name" >&2; exit 2 ;; turn-?* | check-?*) ;; *) echo "bad run: $name" >&2; exit 2 ;; esac
# `kill -1` reaches every process this user has, so never outside the sandbox.
[ -f /run/mis-ready ] && [ "$(id -un)" = agent ] || { echo "mis-stop runs only in the sandbox" >&2; exit 2; }

exit=$HOME/.mis/$name.exit
[ -f "$exit" ] && exit 0
# To every process but PID 1 and this one.
kill -TERM -1 2> /dev/null
i=0
while [ ! -f "$exit" ] && [ $i -lt 50 ]; do
  sleep 0.2
  i=$((i + 1))
done
kill -KILL -1 2> /dev/null
[ -f "$exit" ] || { echo 137 > "$exit.tmp" && mv "$exit.tmp" "$exit"; }
# A Git command it cut off leaves its lock, which nothing holds now, and which would fail collecting the changes.
rm -f "$HOME/site/.git/index.lock"
