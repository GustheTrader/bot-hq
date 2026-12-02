#!/usr/bin/env bash
# TEMPORARY entrypoint of the cloud image (LC-16). REPLACED BY LC-03 (the service supervisor inside Bot HQ).
#
# Until the supervisor lands this is the plan's documented fallback: prepare the data volume, start Build-flow,
# Home Service and Code Mode in the background (each restarted if it exits), then exec Bot HQ.
# Each child gets a clean environment with only its own settings: none of Bot HQ's keys reach them.
set -euo pipefail

D="${DATA_DIR:-/data}"
S="$D/secrets"
umask 077
mkdir -p "$S" "$D/engines" "$D/files" "$D/profiles" "$D/local-screens" "$D/workspace/Projects" \
         "$D/services/buildflow/storage" "$D/services/codemode/wrangler" "$D/services/codemode/mf" "$D/services/xdg"

# A secret shared between Bot HQ and one child, made once on the volume.
ensure_secret() { [ -s "$S/$1" ] || node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" > "$S/$1"; }
ensure_secret buildflow_api_key
ensure_secret buildflow_jwt_secret
ensure_secret codemode_secret
printf 'CODEMODE_SECRET=%s\n' "$(cat "$S/codemode_secret")" > "$D/services/codemode/dev.vars"

# Bot HQ reads these three with req() (env only, no *_FILE) until LC-01. Accept NAME_FILE here, and generate
# SESSION_SECRET on the volume when neither is given.
for name in XAI_API_KEY COMPOSIO_API_KEY SESSION_SECRET; do
  file_var="${name}_FILE"
  if [ -z "${!name:-}" ] && [ -n "${!file_var:-}" ]; then export "$name=$(tr -d '\r\n' < "${!file_var}")"; fi
done
if [ -z "${SESSION_SECRET:-}" ]; then ensure_secret session_secret; export SESSION_SECRET="$(cat "$S/session_secret")"; fi

BF_PORT=3320 HS_PORT=3410 CM_PORT=8792
BASE_ENV=(PATH="$PATH" HOME="$HOME" LANG=C.UTF-8 NODE_ENV=production)

# Run "$@" in $dir forever; a crash restarts it after 3 s. Output is prefixed with the service name.
keep() {
  local name=$1 dir=$2; shift 2
  ( cd "$dir"
    while true; do
      env -i "${BASE_ENV[@]}" "$@" 2>&1 | sed -u "s/^/[$name] /" || true
      echo "[$name] exited; restarting in 3 s" >&2
      sleep 3
    done ) &
}

keep buildflow /app/buildflow/backend \
  PORT=$BF_PORT HOST=127.0.0.1 \
  REDIS_HOST="${REDIS_HOST:-redis}" REDIS_PORT="${REDIS_PORT:-6379}" \
  JWT_SECRET="$(cat "$S/buildflow_jwt_secret")" BUILDFLOW_API_KEY="$(cat "$S/buildflow_api_key")" \
  BUILDFLOW_BOOTSTRAP="${BUILDFLOW_BOOTSTRAP:-}" \
  STORAGE_PATH="$D/services/buildflow/storage" \
  FRONTEND_DIST=/app/buildflow/web FIELD_DIST=/app/buildflow/field \
  CHROMA_HOST=127.0.0.1 \
  node dist/server.js

# Home Service keeps its data in Supabase (plan decision 7). Without SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY it
# still starts, but serves the app's built-in sample records from memory (nothing is saved).
keep homeservice /app/homeservice \
  PORT=$HS_PORT HOST=127.0.0.1 \
  SUPABASE_URL="${SUPABASE_URL:-}" SUPABASE_SERVICE_ROLE_KEY="${SUPABASE_SERVICE_ROLE_KEY:-}" \
  node_modules/.bin/tsx server.ts

keep codemode /app/codemode \
  XDG_CONFIG_HOME="$D/services/xdg" WRANGLER_SEND_METRICS=false CI=1 \
  node_modules/.bin/wrangler dev --ip 127.0.0.1 --port $CM_PORT --var "HQ_URL:http://127.0.0.1:${PORT:-8797}" \
    --persist-to "$D/services/codemode/state" --show-interactive-dev-session=false

export BUILDFLOW_URL="http://127.0.0.1:$BF_PORT" BUILDFLOW_API_KEY_FILE="$S/buildflow_api_key"
export HOMESERVICE_URL="http://127.0.0.1:$HS_PORT"
export CODEMODE_URL="http://127.0.0.1:$CM_PORT" CODEMODE_SECRET_FILE="$S/codemode_secret"
export DB_PATH="${DB_PATH:-$D/grokbot.db}" ENGINES_DIR="${ENGINES_DIR:-$D/engines}"
export LOCAL_SCREENS_DIR="${LOCAL_SCREENS_DIR:-$D/local-screens}" WORKSPACE_PROJECTS_DIR="${WORKSPACE_PROJECTS_DIR:-$D/workspace/Projects}"
export CODE_ROOTS="${CODE_ROOTS:-$D/workspace}" HERMES_HOME_PRIMARY="${HERMES_HOME_PRIMARY:-$D/hermes}"

cd /app/server
exec node dist/index.js
