#!/bin/sh
# Writes the proof key from EDITOR_PROOF_KEY to the file the editor reads, then
# starts the command it is given. Uses shell built-ins only.
set -eu

fail() {
  echo "editor: $1" >&2
  exit 1
}

target="${EDITOR_PROOF_KEY_FILE:-/etc/coolwsd/proof_key}"

[ -n "${EDITOR_PROOF_KEY:-}" ] || fail "EDITOR_PROOF_KEY is not set"
[ "$#" -gt 0 ] || fail "no command to start"

key=$(printf '%b' "$EDITOR_PROOF_KEY")
nl='
'
case "$key" in
  "-----BEGIN RSA PRIVATE KEY-----$nl"*"$nl-----END RSA PRIVATE KEY-----" | \
    "-----BEGIN PRIVATE KEY-----$nl"*"$nl-----END PRIVATE KEY-----") ;;
  *) fail "EDITOR_PROOF_KEY is not a PEM private key" ;;
esac

umask 077
printf '%s\n' "$key" >"$target" || fail "cannot write the proof key"
unset EDITOR_PROOF_KEY key
exec "$@"
