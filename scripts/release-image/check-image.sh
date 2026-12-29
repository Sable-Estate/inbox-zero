#!/usr/bin/env bash
# Runs the production image on a database that holds the schema of the live
# branch, with made-up rows, and checks what the release promises. Needs a
# Postgres server, Docker, psql, curl and a git history that holds LIVE_SHA.
#
#   IMAGE=release-image:test LIVE_SHA=<sha> bash scripts/release-image/check-image.sh
set -euo pipefail

IMAGE=${IMAGE:?set IMAGE to the image to check}
LIVE_SHA=${LIVE_SHA:?set LIVE_SHA to the commit of the live branch}
PG_SERVER=${PG_SERVER:-postgresql://postgres:postgres@127.0.0.1:5432}
PORT=${PORT:-3000}
HEALTH_API_KEY=made-up-health-key
ROOT=$(git rev-parse --show-toplevel)
HERE="$ROOT/scripts/release-image"
WORK=$(mktemp -d)
CONTAINER=""

cleanup() {
  if [[ -n "$CONTAINER" ]]; then docker rm -f "$CONTAINER" >/dev/null 2>&1 || true; fi
  git -C "$ROOT" worktree remove --force "$WORK/live" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# The schema of the live branch comes from its own migrations, applied by the
# image's own migration script.
git -C "$ROOT" cat-file -e "$LIVE_SHA^{commit}" || fail "$LIVE_SHA is not in this checkout; fetch the full history"
git -C "$ROOT" worktree add --detach "$WORK/live" "$LIVE_SHA" >/dev/null

new_database() {
  psql "$PG_SERVER/postgres" -v ON_ERROR_STOP=1 -q -c "DROP DATABASE IF EXISTS $1" -c "CREATE DATABASE $1"
  docker run --rm --network host \
    -v "$WORK/live/apps/web/prisma/migrations:/app/apps/web/prisma/migrations:ro" \
    -e DATABASE_URL="$PG_SERVER/$1" \
    "$IMAGE" /app/docker/scripts/migrate.sh
}

app_env() {
  cat >"$WORK/app.env" <<ENV
DATABASE_URL=$PG_SERVER/$1
DIRECT_URL=$PG_SERVER/$1
GOOGLE_CLIENT_ID=made-up-client-id
GOOGLE_CLIENT_SECRET=made-up-client-secret
EMAIL_ENCRYPT_SECRET=made-up-encrypt-secret
EMAIL_ENCRYPT_SALT=made-up-encrypt-salt
DEFAULT_LLMS=anthropic:made-up-model
ECONOMY_LLMS=anthropic:made-up-model
CHAT_LLMS=anthropic:made-up-model
NANO_LLMS=anthropic:made-up-model
DRAFT_LLMS=anthropic:made-up-model
GOOGLE_PUBSUB_TOPIC_NAME=made-up-topic
INTERNAL_API_KEY=made-up-internal-key
NEXT_PUBLIC_BASE_URL=http://127.0.0.1:$PORT
NEXT_PUBLIC_CHAT_READ_ENABLED=true
HEALTH_API_KEY=$HEALTH_API_KEY
PORT=$PORT
HOSTNAME=127.0.0.1
ENV
}

echo "== Upgrade with rows"
new_database release_up
psql "$PG_SERVER/release_up" -v ON_ERROR_STOP=1 -q -f "$HERE/made-up-rows.sql"
psql "$PG_SERVER/release_up" -At -f "$HERE/row-counts.sql" >"$WORK/before.txt"

app_env release_up
CONTAINER=$(docker run -d --network host --env-file "$WORK/app.env" "$IMAGE")

for _ in $(seq 1 120); do
  if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null; then break; fi
  if [[ "$(docker inspect -f '{{.State.Running}}' "$CONTAINER")" != "true" ]]; then
    docker logs "$CONTAINER" || true
    fail "the container stopped before it answered"
  fi
  sleep 2
done

code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/login")
[[ "$code" == "200" ]] || fail "/login answered $code"

health=$(curl -s -w '\n%{http_code}' -H "x-health-api-key: $HEALTH_API_KEY" "http://127.0.0.1:$PORT/api/health")
[[ "$(tail -n1 <<<"$health")" == "200" ]] || fail "/api/health did not answer 200: $health"
grep -q '"healthy"' <<<"$health" || fail "/api/health did not say healthy: $health"

# A placeholder left in the build output would show in the browser.
left=$(docker exec "$CONTAINER" sh -c "grep -rilE 'NEXT_PUBLIC_[A-Z0-9_]+_PLACEHOLDER' /app/apps/web/.next /app/apps/web/public || true")
[[ -z "$left" ]] || fail "placeholders are left in: $left"

# The browser files hold the value the container started with.
held=$(docker exec "$CONTAINER" grep -rlF 'NEXT_PUBLIC_CHAT_READ_ENABLED:"true"' /app/apps/web/.next/static || true)
[[ -n "$held" ]] ||
  fail "the browser files do not hold NEXT_PUBLIC_CHAT_READ_ENABLED as true"

docker exec "$CONTAINER" sh -c 'test -f /app/apps/web/generated/mcp-app/manifest.json && test -f /app/apps/web/generated/mcp-app/mail.html' ||
  fail "the viewer is missing from the image"

docker rm -f "$CONTAINER" >/dev/null
CONTAINER=""

psql "$PG_SERVER/release_up" -v ON_ERROR_STOP=1 -q -f "$HERE/check-rows.sql"
psql "$PG_SERVER/release_up" -At -f "$HERE/row-counts.sql" >"$WORK/after.txt"
# Every table that existed before keeps its rows.
if ! diff <(sort "$WORK/before.txt") <(awk -F'|' 'NR == FNR { old[$1] = 1; next } old[$1]' "$WORK/before.txt" "$WORK/after.txt" | sort); then
  fail "a table changed its row count"
fi
echo "PASS: upgrade with rows"

echo "== Refusal on a duplicate company sign-in domain"
new_database release_refuse
psql "$PG_SERVER/release_refuse" -v ON_ERROR_STOP=1 -q -f "$HERE/duplicate-sso-domain.sql"
app_env release_refuse
status=0
timeout 600 docker run --rm --name release-refusal --network host --env-file "$WORK/app.env" "$IMAGE" >"$WORK/refusal.log" 2>&1 || status=$?
cat "$WORK/refusal.log"
[[ "$status" -ne 0 ]] || fail "the image started on a database its migration refuses"
grep -q "20261225150000_unique_sso_provider_domain" "$WORK/refusal.log" || fail "the log does not name the failed migration"
if curl -fsS -o /dev/null "http://127.0.0.1:$PORT/login" 2>/dev/null; then
  fail "a server answers after the refusal"
fi
echo "PASS: refusal (exit code $status)"
