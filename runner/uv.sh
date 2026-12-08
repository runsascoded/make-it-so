#!/bin/sh
# The sandbox has no uv, and its network doesn't reach PyPI. Sites' `uv run --script` tools (EPC's
# `scripts/section-og.py`, run by `pnpm og:sections`) run on the system Python instead, with the packages the image
# installs (click, Pillow); a script that needs others fails on its import.
if [ "${1-}" = run ] && [ "${2-}" = --script ] && [ $# -ge 3 ]; then
  shift 2
  exec python3 "$@"
fi
echo "uv isn't available in make-it-so's sandbox: only \`uv run --script <file>\`, on the system Python (with click and Pillow)" >&2
exit 1
