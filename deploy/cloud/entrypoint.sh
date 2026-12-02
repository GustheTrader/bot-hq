#!/usr/bin/env bash
# Cloud image entrypoint: prepares the data volume, then runs Bot HQ. Bot HQ's own supervisor (SERVICES, LC-03)
# starts and watches Build-flow, Home Service and Code Mode, and watches Redis; this script only does what has to
# happen before that: the default config, the shared secrets and the children's key files.
set -euo pipefail

D="${DATA_DIR:-/data}"
S="$D/secrets"
umask 077
mkdir -p "$S" "$HOME" "$D/buildflow/storage" "$D/codemode/wrangler" "$D/codemode/mf"

# The supervised services, on first start only: after that /data/config.json is the owner's to change.
[ -f "$D/config.json" ] || cp /app/deploy/config.cloud.json "$D/config.json"

# Secrets shared between Bot HQ and one child, made once on the volume. (SESSION_SECRET is the server's own.)
ensure_secret() { [ -s "$S/$1" ] || node -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))" > "$S/$1"; }
ensure_secret buildflow_api_key
ensure_secret buildflow_jwt_secret
ensure_secret codemode_secret

# The children's key files (SERVICES envFiles), rewritten at every start from the secrets and the container's env.
{ echo "JWT_SECRET=$(cat "$S/buildflow_jwt_secret")"; echo "BUILDFLOW_API_KEY=$(cat "$S/buildflow_api_key")"
  [ -n "${BUILDFLOW_BOOTSTRAP:-}" ] && echo "BUILDFLOW_BOOTSTRAP=$BUILDFLOW_BOOTSTRAP"; true; } > "$S/buildflow.env"
# Home Service keeps its data in Supabase (plan decision 7). Without these two it still starts, but serves the
# app's built-in sample records from memory (nothing is saved).
{ [ -n "${SUPABASE_URL:-}" ] && echo "SUPABASE_URL=$SUPABASE_URL"
  [ -n "${SUPABASE_SERVICE_ROLE_KEY:-}" ] && echo "SUPABASE_SERVICE_ROLE_KEY=$SUPABASE_SERVICE_ROLE_KEY"; true; } > "$S/homeservice.env"
printf 'CODEMODE_SECRET=%s\n' "$(cat "$S/codemode_secret")" > "$D/codemode/dev.vars"
export BUILDFLOW_API_KEY_FILE="$S/buildflow_api_key" CODEMODE_SECRET_FILE="$S/codemode_secret"

# The primary bot's Hermes home for the optional `hermes` compose service (profile "hermes"). HERMES_SETUP=0 skips it.
if [ "${HERMES_SETUP:-1}" = 1 ]; then node /app/deploy/hermes-setup.mjs; fi

cd /app/server
exec node dist/index.js
