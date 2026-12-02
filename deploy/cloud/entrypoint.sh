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
# app's built-in sample records from memory (nothing is saved). Each may be given as NAME or NAME_FILE (bothq.env).
setting() { # NAME: its value, or the contents of the file NAME_FILE names
  local v="${!1:-}" f; f="${1}_FILE"; f="${!f:-}"
  if [ -z "$v" ] && [ -n "$f" ]; then
    if [ -r "$f" ]; then v="$(tr -d '\r\n' < "$f")"; else echo "[entrypoint] $1_FILE=$f cannot be read; $1 is not set" >&2; fi
  fi
  printf '%s' "$v"
}
SB_URL="$(setting SUPABASE_URL)"; SB_KEY="$(setting SUPABASE_SERVICE_ROLE_KEY)"
{ [ -n "$SB_URL" ] && echo "SUPABASE_URL=$SB_URL"
  [ -n "$SB_KEY" ] && echo "SUPABASE_SERVICE_ROLE_KEY=$SB_KEY"; true; } > "$S/homeservice.env"
[ -n "$SB_URL" ] && [ -z "$SB_KEY" ] && echo "[entrypoint] SUPABASE_URL is set but SUPABASE_SERVICE_ROLE_KEY is not: Home Service saves nothing" >&2
unset SB_URL SB_KEY
printf 'CODEMODE_SECRET=%s\n' "$(cat "$S/codemode_secret")" > "$D/codemode/dev.vars"
export BUILDFLOW_API_KEY_FILE="$S/buildflow_api_key" CODEMODE_SECRET_FILE="$S/codemode_secret"

# The primary bot's Hermes home for the optional `hermes` compose service (profile "hermes"). HERMES_SETUP=0 skips it.
# Optional, so it never keeps Bot HQ from starting: a failure (e.g. a hand-edited, invalid hermes/config.yaml) is logged.
if [ "${HERMES_SETUP:-1}" = 1 ]; then
  node /app/deploy/hermes-setup.mjs || echo "[entrypoint] Hermes setup failed (above); Bot HQ starts anyway, the hermes service may not reach it" >&2
fi

cd /app/server
exec node dist/index.js
