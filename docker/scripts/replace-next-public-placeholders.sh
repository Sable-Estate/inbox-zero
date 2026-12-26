#!/bin/sh
set -e

# Next.js inlines NEXT_PUBLIC_ values at build time. Docker images build with
# placeholder values, then this script swaps those placeholders for runtime envs.
# The search and the rewrite are done by node, so no other tool is needed.

case "$0" in
*/*) SCRIPT_DIR=${0%/*} ;;
*) SCRIPT_DIR=. ;;
esac

exec node "$SCRIPT_DIR/replace-placeholders-in-files.mjs"
