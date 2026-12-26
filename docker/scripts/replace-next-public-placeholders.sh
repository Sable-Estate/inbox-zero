#!/bin/sh
set -e

# Next.js inlines NEXT_PUBLIC_ values at build time. Docker images build with
# placeholder values, then this script swaps those placeholders for runtime envs.
# The build output is walked once to find the files, and each file is rewritten
# once with every setting.

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
BUILD_OUTPUT_PATHS="apps/web/.next/ apps/web/public/"
NEXT_PUBLIC_PLACEHOLDER_PATTERN='http://NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER|NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER'

FILE_LIST=$(mktemp)
trap 'rm -f "$FILE_LIST"' EXIT

grep -r -l -Z -E "$NEXT_PUBLIC_PLACEHOLDER_PATTERN" $BUILD_OUTPUT_PATHS 2>/dev/null >"$FILE_LIST" || true
[ -s "$FILE_LIST" ] || exit 0

# shellcheck disable=SC2046
set -- $(xargs -0 grep -h -o -E "$NEXT_PUBLIC_PLACEHOLDER_PATTERN" <"$FILE_LIST" | sort -u)
exec node "$SCRIPT_DIR/replace-placeholders-in-files.mjs" "$FILE_LIST" "$@"
