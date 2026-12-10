#!/bin/sh
# One of the site's checks (its build or its tests) after an agent turn, detached by the Durable Object like
# `mis-turn`:
#
#   mis-check <name> <command>
#
# Runs the command, from the deployment's config, in ~/site with a 10-minute limit (`CHECK_MINUTES` in
# `src/runner/core.ts`). Writes its output to ~/.mis/check-<name>.out, then its exit status (124 if it ran out of
# time) to check-<name>.exit, which the Durable Object polls for.
set -u
name=$1 cmd=$2
case "$name" in *[!0-9-]* | '') echo "bad check name: $name" >&2; exit 2 ;; esac

mis=$HOME/.mis
cd "$HOME/site" || exit 2
# Outlive `mis-stop`'s signal, to write the exit status.
trap : TERM
# `timeout` stops the command's whole process group, so a hung test runner's children go too.
NO_COLOR=1 FORCE_COLOR=0 timeout -k 10 600 sh -lc "$cmd" < /dev/null > "$mis/check-$name.out" 2>&1
echo $? > "$mis/check-$name.exit.tmp" && mv "$mis/check-$name.exit.tmp" "$mis/check-$name.exit"
