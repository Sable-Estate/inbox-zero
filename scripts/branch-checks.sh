#!/usr/bin/env bash
set -uo pipefail

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"
BASE_REF=${1:?Usage: bash scripts/branch-checks.sh <base-ref>}
BASE_SHA=$(git rev-parse "$BASE_REF")
STEPS=${BRANCH_CHECKS_STEPS:-lint,typecheck,tests,prisma,migrations}
TEMP_DIR=$(mktemp -d)
FAILURES=0

if command -v pnpm >/dev/null 2>&1; then
  PNPM=(pnpm)
else
  PNPM=(corepack pnpm)
  mkdir -p "$TEMP_DIR/bin"
  printf '#!/bin/sh\nexec corepack pnpm "$@"\n' >"$TEMP_DIR/bin/pnpm"
  chmod +x "$TEMP_DIR/bin/pnpm"
  export PATH="$TEMP_DIR/bin:$PATH"
fi

cleanup() {
  git worktree remove --force "$TEMP_DIR/base" 2>/dev/null || true
  git worktree remove --force "$TEMP_DIR/production" 2>/dev/null || true
  rm -rf "$TEMP_DIR"
}
trap cleanup EXIT

if [[ ! -x apps/web/node_modules/.bin/tsc ]]; then
  bash scripts/pnpm-install-without-desktop.sh --frozen-lockfile || exit 1
fi

selected() {
  [[ ",$STEPS," == *",$1,"* ]]
}

report() {
  if [[ $2 -eq 0 ]]; then
    echo "PASS: $1"
  else
    echo "FAIL: $1"
    FAILURES=1
  fi
}

add_worktree() {
  local ref=$1 path=$2
  git worktree add --detach "$path" "$ref" >/dev/null || return 1
  ln -s "$ROOT/node_modules" "$path/node_modules"
  ln -s "$ROOT/apps/web/node_modules" "$path/apps/web/node_modules"
  if [[ -f "$path/apps/web/prisma/schema.prisma" ]]; then
    (cd "$path/apps/web" && "$ROOT/apps/web/node_modules/.bin/prisma" generate >/dev/null) || return 1
  fi
}

run_tsc() {
  local directory=$1 output=$2 status
  (cd "$directory" && NODE_OPTIONS=--max-old-space-size=16384 "$ROOT/apps/web/node_modules/.bin/tsc" --noEmit --pretty false) >"$output.raw" 2>&1
  status=$?
  grep -E 'error TS[0-9]+:' "$output.raw" |
    sed "s|$directory|.|g" |
    sed -E 's/\([0-9]+,[0-9]+\)(: error TS[0-9]+:)/\1/' >"$output"
  return "$status"
}

has_typescript_errors() {
  grep -Eq 'error TS[0-9]+:' "$1"
}

mapfile -t changed_files < <(git diff --name-only --diff-filter=ACMR "$BASE_SHA"...HEAD)

if selected lint; then
  lint_files=()
  for file in "${changed_files[@]}"; do
    if [[ $file =~ \.(js|jsx|mjs|cjs|ts|tsx|json|jsonc|css|graphql|gql)$ ]]; then
      lint_files+=("$file")
    fi
  done
  lint_status=0
  if ((${#lint_files[@]})); then
    "${PNPM[@]}" exec biome check "${lint_files[@]}" || lint_status=1
  fi
  report "changed-file lint" "$lint_status"
fi

if selected typecheck; then
  run_tsc "$ROOT/apps/web" "$TEMP_DIR/head-types.txt"
  head_status=$?
  add_worktree "$BASE_SHA" "$TEMP_DIR/base"
  base_worktree_status=$?
  if [[ $base_worktree_status -eq 0 ]]; then
    run_tsc "$TEMP_DIR/base/apps/web" "$TEMP_DIR/base-types.txt"
    base_status=$?
  else
    base_status=1
  fi

  if [[ $head_status -ne 0 ]] && ! has_typescript_errors "$TEMP_DIR/head-types.txt"; then
    cat "$TEMP_DIR/head-types.txt"
    report "apps/web type check (type checker did not complete)" 1
  elif [[ $base_status -ne 0 ]] && ! has_typescript_errors "$TEMP_DIR/base-types.txt"; then
    cat "$TEMP_DIR/base-types.txt"
    report "apps/web base type comparison (type checker did not complete)" 1
  else
    comm -23 <(sort -u "$TEMP_DIR/head-types.txt") <(sort -u "$TEMP_DIR/base-types.txt") >"$TEMP_DIR/new-types.txt"
    if [[ -s "$TEMP_DIR/new-types.txt" ]]; then
      cat "$TEMP_DIR/new-types.txt"
      report "apps/web type check compared with $BASE_REF" 1
    else
      base_error_count=$(grep -cE 'error TS[0-9]+:' "$TEMP_DIR/base-types.txt" || true)
      if [[ $base_error_count -gt 0 ]]; then
        grep -E 'error TS[0-9]+:' "$TEMP_DIR/base-types.txt"
      fi
      echo "Base has $base_error_count existing TypeScript errors"
      report "apps/web type check compared with $BASE_REF" 0
    fi
  fi
fi

if selected tests || selected package-tests; then
  test_status=0
  web_related=()
  web_tests=()
  declare -A package_directories=()
  for file in "${changed_files[@]}"; do
    if [[ $file == apps/web/*.ts || $file == apps/web/*.tsx ]]; then
      relative=${file#apps/web/}
      if [[ $relative == *.test.ts || $relative == *.test.tsx || $relative == *.spec.ts || $relative == *.spec.tsx ]]; then
        web_tests+=("$relative")
      else
        web_related+=("$relative")
      fi
    elif [[ $file == packages/*/* ]]; then
      package=${file#packages/}
      package_directories["packages/${package%%/*}"]=1
    elif [[ $file == apps/worker/* ]]; then
      package_directories["apps/worker"]=1
    fi
  done

  if selected tests; then
    web_test_status=0
    if ((${#web_related[@]})); then
      (cd apps/web && RUN_AI_TESTS=false "${PNPM[@]}" exec vitest related --run "${web_related[@]}") >"$TEMP_DIR/web-related.log" 2>&1 || web_test_status=1
      cat "$TEMP_DIR/web-related.log"
    fi
    if ((${#web_tests[@]})); then
      (cd apps/web && RUN_AI_TESTS=false "${PNPM[@]}" exec vitest run "${web_tests[@]}") >"$TEMP_DIR/web-tests.log" 2>&1 || web_test_status=1
      cat "$TEMP_DIR/web-tests.log"
    fi
    if [[ $web_test_status -ne 0 ]]; then
      failing_tests=$(cat "$TEMP_DIR"/web-*.log | sed -nE 's/^.*FAIL[[:space:]]+([^[:space:]]+\.(test|spec)\.(ts|tsx)).*$/\1/p' | sort -u)
      if [[ -z $failing_tests ]]; then
        test_status=1
      elif [[ ! -d $TEMP_DIR/base ]] && ! add_worktree "$BASE_SHA" "$TEMP_DIR/base"; then
        echo "Unable to check failing tests on $BASE_REF"
        test_status=1
      else
        while IFS= read -r test_file; do
          if (cd "$TEMP_DIR/base/apps/web" && RUN_AI_TESTS=false "${PNPM[@]}" exec vitest run "$test_file") >"$TEMP_DIR/base-test.log" 2>&1; then
            echo "new failure: $test_file"
            test_status=1
          else
            echo "fails on the base as well: $test_file"
          fi
        done <<<"$failing_tests"
      fi
    fi

    # Access proofs run on every branch, whatever it changes, and any failure
    # fails the check without a base comparison.
    access_proof_tests=(
      app/api/route-access.test.ts
      app/api/route-refusals.test.ts
      app/api/webhook-refusals.test.ts
      app/api/queue-refusals.test.ts
      utils/actions/server-action-access.test.ts
      utils/route-wrappers.test.ts
      utils/actions/safe-action.test.ts
      app/api/health/route.test.ts
      app/api/raven/session-check/route.test.ts
      app/api/wopi/files/wopi.test.ts
    )
    access_status=0
    for test_file in "${access_proof_tests[@]}"; do
      if [[ ! -f apps/web/$test_file ]]; then
        echo "missing access proof: apps/web/$test_file"
        access_status=1
      fi
    done
    if [[ $access_status -eq 0 ]]; then
      (cd apps/web && RUN_AI_TESTS=false "${PNPM[@]}" exec vitest run "${access_proof_tests[@]}") || access_status=1
    fi
    report "access proof tests" "$access_status"
    if [[ $access_status -ne 0 ]]; then
      test_status=1
    fi
  fi
  for directory in "${!package_directories[@]}"; do
    node -e 'const p=require(process.cwd() + "/" + process.argv[1]); process.exit(p.scripts?.test ? 0 : 2)' "$directory/package.json"
    manifest_status=$?
    if [[ $manifest_status -eq 0 ]]; then
      (cd "$directory" && RUN_AI_TESTS=false "${PNPM[@]}" test) || test_status=1
    elif [[ $manifest_status -eq 2 ]]; then
      echo "$directory has no test script"
      test_status=1
    else
      test_status=1
    fi
  done
  report "affected web, package, and worker tests" "$test_status"
fi

if selected prisma; then
  "${PNPM[@]}" --filter inbox-zero-ai exec prisma validate
  report "Prisma schema validation" $?
fi

if selected migrations; then
  database_url=${CHECK_DATABASE_URL:-postgresql://postgres:postgres@127.0.0.1:5432/inboxzero_test}
  production_ref=$(git rev-parse --verify feat/mcp-send-draft 2>/dev/null || git rev-parse --verify origin/feat/mcp-send-draft)
  if ! command -v psql >/dev/null 2>&1 || ! pg_isready -d "$database_url" >/dev/null 2>&1; then
    report "database upgrades (Postgres is not available at $database_url)" 1
  else
    broken_migration=""
    for source in base production; do
      if [[ $source == base ]]; then
        ref=$BASE_SHA
      else
        ref=$production_ref
      fi
      path="$TEMP_DIR/$source"
      if [[ ! -d $path ]] && ! add_worktree "$ref" "$path"; then
        report "$source database upgrade checkout" 1
        continue
      fi
      if ! psql "$database_url" -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' >/dev/null; then
        report "$source database reset" 1
        continue
      fi
      if ! (cd "$path/apps/web" && DATABASE_URL="$database_url" DIRECT_URL="$database_url" "$ROOT/apps/web/node_modules/.bin/prisma" migrate deploy) >"$TEMP_DIR/$source-migrations.log" 2>&1; then
        if [[ $source != base ]]; then
          cat "$TEMP_DIR/$source-migrations.log"
          report "$source base migrations" 1
          continue
        fi
        broken_migration=$(grep -oE '[0-9]{14}_[^/[:space:]]+' "$TEMP_DIR/$source-migrations.log" | tail -1)
        if [[ -z $broken_migration ]]; then
          cat "$TEMP_DIR/$source-migrations.log"
          report "base migrations (could not identify broken migration)" 1
          continue
        fi
        echo "Base upgrade not possible, base is broken at $broken_migration"
        if ! psql "$database_url" -v ON_ERROR_STOP=1 -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;' >/dev/null; then
          report "corrected-chain database reset" 1
          continue
        fi
        (cd "$ROOT/apps/web" && DATABASE_URL="$database_url" DIRECT_URL="$database_url" "$ROOT/apps/web/node_modules/.bin/prisma" migrate deploy --config prisma.test-db.config.ts) &&
          report "corrected migration chain from empty" 0 ||
          report "corrected migration chain from empty" 1
        continue
      fi
      (cd "$ROOT/apps/web" && DATABASE_URL="$database_url" DIRECT_URL="$database_url" "$ROOT/apps/web/node_modules/.bin/prisma" migrate deploy --config prisma.test-db.config.ts) &&
        report "$source-to-PR database upgrade" 0 ||
        report "$source-to-PR database upgrade" 1
    done

    migration_status=0
    while IFS= read -r file; do
      if ! git diff --quiet "$BASE_SHA"..HEAD -- "$file"; then
        if [[ -n $broken_migration && $file == "apps/web/prisma/migrations/$broken_migration/"* ]]; then
          echo "Allowing correction to the one broken base migration: $broken_migration"
        else
          echo "Migration already on $BASE_REF changed or removed: $file"
          migration_status=1
        fi
      fi
    done < <(git ls-tree -r --name-only "$BASE_SHA" -- apps/web/prisma/migrations)
    report "base migration immutability" "$migration_status"
  fi
fi

if [[ $FAILURES -eq 0 ]]; then
  echo "PASS: branch checks"
else
  echo "FAIL: branch checks"
fi
exit "$FAILURES"
