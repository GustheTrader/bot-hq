#!/usr/bin/env bash
# Cloud smoke test (LC-22): checks a compose deployment of Bot HQ end to end, by script.
#
#   scripts/cloud-smoke.sh                       # against deploy/cloud/compose.yaml, project "bothq", already up
#   scripts/cloud-smoke.sh --up                  # docker compose up -d first (and wait for health)
#   SMOKE_URL=https://hq.example.com scripts/cloud-smoke.sh   # HTTP checks against that address
#
# Settings (environment): SMOKE_COMPOSE_FILE (deploy/cloud/compose.yaml), SMOKE_PROJECT (bothq), SMOKE_URL
# (http://127.0.0.1:${BOTHQ_HTTP_PORT:-8797}), SMOKE_EMAIL (smoke@bothq.test; must be in ALLOWED_EMAILS when that is
# set), SMOKE_TURN_TIMEOUT (180 s).
#
# Sign-in: Google via Composio cannot be scripted, so the script uses the owner key (POST /api/auth/owner,
# lib/auth.ts isOwnerKey), an HMAC of the session secret that it computes INSIDE the bothq container (the secret
# never leaves it). It creates or reuses the user SMOKE_EMAIL; that user's main bot is the one tested.
#
# Results: GREEN pass, YELLOW skipped because something is not configured here (says what), RED failure.
# Exit status 1 when anything is RED, else 0.
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
F="${SMOKE_COMPOSE_FILE:-$ROOT/deploy/cloud/compose.yaml}"
P="${SMOKE_PROJECT:-bothq}"
URL="${SMOKE_URL:-http://127.0.0.1:${BOTHQ_HTTP_PORT:-8797}}"; URL="${URL%/}"
EMAIL="${SMOKE_EMAIL:-smoke@bothq.test}"
TURN_TIMEOUT="${SMOKE_TURN_TIMEOUT:-180}"
WORK="$(mktemp -d)"; trap 'rm -rf "$WORK"' EXIT
JAR="$WORK/cookies"

if [ -t 1 ]; then G=$'\e[32m' Y=$'\e[33m' R=$'\e[31m' N=$'\e[0m'; else G= Y= R= N=; fi
reds=0 yellows=0 greens=0
green()  { greens=$((greens+1));   printf '%sGREEN %s %s\n' "$G" "$N" "$*"; }
yellow() { yellows=$((yellows+1)); printf '%sYELLOW%s %s\n' "$Y" "$N" "$*"; }
red()    { reds=$((reds+1));       printf '%sRED   %s %s\n' "$R" "$N" "$*"; }

dc() { docker compose -f "$F" -p "$P" "$@"; }
# Run JS in the bothq container (node is there; the host may have no node, jq or python).
inbox() { dc exec -T bothq node -e "$1"; }
# jsonget '<js expression over d>' < json
jsonget() { inbox "let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{let d;try{d=JSON.parse(s)}catch{process.exit(3)};const v=($1);process.stdout.write(v===undefined||v===null?'':typeof v==='object'?JSON.stringify(v):String(v))})"; }
code() { curl -sS -o "$WORK/body" -w '%{http_code}' "$@" 2>/dev/null || echo 000; }

echo "Bot HQ cloud smoke test: $URL (compose project $P)"

if [ "${1:-}" = --up ]; then
  dc up -d >/dev/null 2>&1 || { red "docker compose up failed"; exit 1; }
fi
for i in $(seq 1 90); do [ "$(code "$URL/api/health")" = 200 ] && break; sleep 2; done

# ---------- 1. the app answers ----------
c=$(code "$URL/api/health")
[ "$c" = 200 ] && grep -q '"ok":true' "$WORK/body" && green "health: /api/health ok" || { red "health: /api/health answered $c"; echo "Stopping: the app is not up."; exit 1; }
c=$(code "$URL/")
[ "$c" = 200 ] && grep -q '<div id="root">' "$WORK/body" && green "web app: / serves the built index ($(grep -o '<title>[^<]*' "$WORK/body" | cut -c8-))" || red "web app: / answered $c"
js=$(grep -o 'src="/assets/[^"]*\.js"' "$WORK/body" | head -1 | cut -d'"' -f2)
[ -n "$js" ] && [ "$(code "$URL$js")" = 200 ] && green "web app: its script $js loads" || red "web app: script ${js:-?} did not load"

# ---------- 2. sign in with the owner key ----------
KEY=$(inbox "const fs=require('fs'),c=require('crypto');const s=(process.env.SESSION_SECRET||(process.env.SESSION_SECRET_FILE?fs.readFileSync(process.env.SESSION_SECRET_FILE,'utf8'):fs.readFileSync((process.env.DATA_DIR||'/data')+'/secrets/session_secret','utf8'))).trim();process.stdout.write(c.createHmac('sha256',s).update('owner-login').digest('hex'))" 2>/dev/null)
c=$(code -c "$JAR" -X POST -H "authorization: Bearer $KEY" -H 'content-type: application/json' "$URL/api/auth/owner" -d "{\"email\":\"$EMAIL\",\"name\":\"Cloud smoke test\"}")
if [ "$c" = 200 ]; then green "sign-in: owner key session for $EMAIL"; else red "sign-in: /api/auth/owner answered $c $(cat "$WORK/body")"; echo "Stopping: nothing else can be checked signed out."; exit 1; fi

# ---------- 3. a bot and its conversation ----------
code -b "$JAR" "$URL/api/bots" >/dev/null
BOT=$(jsonget "(d.bots.find(b=>b.isPrimary)||d.bots.find(b=>b.kind!=='team')||{}).id" < "$WORK/body")
NAME=$(jsonget "(d.bots.find(b=>b.id==='$BOT')||{}).name" < "$WORK/body")
[ -n "$BOT" ] && green "bots: main bot $NAME ($BOT) exists" || { red "bots: no bot for $EMAIL ($(head -c 200 "$WORK/body"))"; exit 1; }
c=$(code -b "$JAR" "$URL/api/bots/$BOT/rows?limit=5")
[ "$c" = 200 ] && green "conversation: rows readable ($(jsonget 'd.rows.length' < "$WORK/body") recent)" || red "conversation: rows answered $c"

# ---------- 4. a bot turn (needs an engine with a model) ----------
code -b "$JAR" "$URL/api/bots/$BOT/engine" >/dev/null
EST=$(jsonget 'd.engine.status' < "$WORK/body"); EERR=$(jsonget 'd.engine.error' < "$WORK/body")
CONNECTED=$(jsonget "d.engine.providers.filter(p=>p.connected).map(p=>p.id).join(',')" < "$WORK/body")
if [ "$EST" != ready ]; then
  yellow "bot turn: SKIPPED, the bot's engine is $EST${EERR:+ ($EERR)}. Start the hermes profile or set an engine."
elif [ -z "$CONNECTED" ]; then
  green "engine: Hermes $(jsonget 'd.engine.version' < "$WORK/body") is ready for $NAME"
  yellow "bot turn: SKIPPED, the engine has no model provider signed in (add a key to the Hermes home, or run 'hermes model')."
else
  green "engine: ready, providers signed in: $CONNECTED"
  before=$(code -b "$JAR" "$URL/api/bots/$BOT/rows?limit=1" >/dev/null; jsonget 'd.rows.length?d.rows[d.rows.length-1].seq:0' < "$WORK/body")
  c=$(code -b "$JAR" -X POST -H 'content-type: application/json' "$URL/api/bots/$BOT/messages" -d '{"text":"Cloud smoke test: reply with the single word PONG."}')
  [ "$c" = 200 ] || red "bot turn: sending answered $c"
  got=
  for i in $(seq 1 $((TURN_TIMEOUT/3))); do
    code -b "$JAR" "$URL/api/bots/$BOT/rows?limit=20" >/dev/null
    got=$(jsonget "(d.rows.filter(r=>r.seq>$before&&r.body.type==='message'&&r.body.role==='assistant'&&(r.body.text||'').trim()).pop()||{body:{}}).body.text" < "$WORK/body")
    [ -n "$got" ] && break; sleep 3
  done
  [ -n "$got" ] && green "bot turn: $NAME replied: $(printf '%s' "$got" | tr '\n' ' ' | cut -c1-80)" || red "bot turn: no reply within ${TURN_TIMEOUT}s"
fi

# ---------- 5. approval card: the gate every write tool goes through ----------
# The bot's own MCP endpoint is called the way its agent calls it (same token, engine.ts mcpToken) with a write tool
# that always asks first. The card must appear and wait; the script DENIES it, so nothing is written anywhere.
# This needs no model. Whether a model DECIDES to call a write tool is covered by the bot turn above.
MCPTOK=$(inbox "const fs=require('fs'),c=require('crypto');const s=(process.env.SESSION_SECRET||(process.env.SESSION_SECRET_FILE?fs.readFileSync(process.env.SESSION_SECRET_FILE,'utf8'):fs.readFileSync((process.env.DATA_DIR||'/data')+'/secrets/session_secret','utf8'))).trim();process.stdout.write(c.createHmac('sha256',s).update('mcp:$BOT').digest('hex'))")
curl -sS -m 120 -X POST -H "authorization: Bearer $MCPTOK" -H 'content-type: application/json' "$URL/mcp/$BOT" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"buildflow_add_daily_log","arguments":{"job_id":"smoke-test-no-such-job","work_performed":"Cloud smoke test: this approval is denied by the script."}}}' \
  > "$WORK/mcp" 2>/dev/null &
MCPPID=$!
APR= SEQ=
for i in $(seq 1 20); do
  sleep 1
  code -b "$JAR" "$URL/api/bots/$BOT/rows?limit=20" >/dev/null
  read -r APR SEQ < <(jsonget "(r=>r?r.body.approvalId+' '+r.seq:'')(d.rows.filter(r=>r.body.type==='card'&&r.body.card==='approval'&&r.body.status==='pending'&&(r.body.detail||'').includes('smoke-test-no-such-job')).pop())" < "$WORK/body"; echo)
  [ -n "$APR" ] && break
done
if [ -z "$APR" ]; then
  red "approval: no pending approval card appeared for a write tool"; kill $MCPPID 2>/dev/null
else
  green "approval: card $APR is pending and the tool call is waiting"
  c=$(code -b "$JAR" -X POST -H 'content-type: application/json' "$URL/api/approvals/$APR" -d '{"decision":"deny"}')
  wait $MCPPID
  if [ "$c" = 200 ] && grep -q 'declined' "$WORK/mcp"; then green "approval: denied; the tool call returned 'declined' and nothing was written"; else red "approval: deny answered $c, tool call returned: $(head -c 200 "$WORK/mcp")"; fi
  code -b "$JAR" "$URL/api/bots/$BOT/rows?limit=40" >/dev/null
  st=$(jsonget "(d.rows.find(r=>r.seq===$SEQ)||{body:{}}).body.status" < "$WORK/body")
  [ "$st" = denied ] && green "approval: the card now shows 'denied'" || red "approval: card status is '$st'"
fi

# ---------- 6. embedded apps, signed in ----------
c=$(code -b "$JAR" "$URL/buildflow/"); a=$(grep -o 'src="/buildflow/assets/[^"]*' "$WORK/body" | head -1 | cut -d'"' -f2)
[ "$c" = 200 ] && [ -n "$a" ] && [ "$(code -b "$JAR" "$URL$a")" = 200 ] && green "Build-flow: /buildflow/ loads with its assets" || red "Build-flow: /buildflow/ answered $c"
c=$(code -b "$JAR" "$URL/buildflow/api/v1/projects")
[ "$c" = 200 ] && green "Build-flow: API through Bot HQ ($(jsonget 'd.count' < "$WORK/body") jobs)" || red "Build-flow: API answered $c $(head -c 120 "$WORK/body")"
c=$(code "$URL/buildflow/"); [ "$c" = 401 ] && green "Build-flow: signed out gets 401" || red "Build-flow: signed out got $c"
c=$(code "$URL/field/"); [ "$c" = 200 ] && green "Build-flow: crew app /field/ is public" || red "Build-flow: /field/ answered $c"
c=$(code -b "$JAR" "$URL/homeservice/"); a=$(grep -o 'src="/homeservice/assets/[^"]*' "$WORK/body" | head -1 | cut -d'"' -f2)
[ "$c" = 200 ] && [ -n "$a" ] && [ "$(code -b "$JAR" "$URL$a")" = 200 ] && green "Home Service: /homeservice/ loads with its assets" || red "Home Service: /homeservice/ answered $c"
c=$(code -b "$JAR" "$URL/homeservice/api/crm/overview")
[ "$c" = 200 ] && green "Home Service: API through Bot HQ" || red "Home Service: API answered $c"
if [ -z "$(dc exec -T bothq printenv SUPABASE_URL 2>/dev/null)" ]; then yellow "Home Service: SUPABASE_URL is not set: it serves its built-in sample records and saves nothing"; fi
c=$(code "$URL/homeservice/"); [ "$c" = 401 ] && green "Home Service: signed out gets 401" || red "Home Service: signed out got $c"

# ---------- 7. services inside the container ----------
# Placeholder until LC-03: today the entrypoint starts them, so check their processes and ports directly.
# With the supervisor this becomes its status (HQ activity).
svc=$(dc exec -T bothq sh -c '
  ps -eo args | grep -q "[n]ode dist/server.js" && echo "buildflow:proc"
  ps -eo args | grep -q "[t]sx/dist/preflight" && echo "homeservice:proc"
  ps -eo args | grep -q "[w]orkerd serve" && echo "codemode:proc"
  curl -fsS -m 5 http://127.0.0.1:3320/health | grep -q "\"redis\":true" && echo "buildflow:health"
  curl -fsS -m 5 -o /dev/null http://127.0.0.1:3410/ && echo "homeservice:http"
  [ "$(curl -sS -m 5 -o /dev/null -w "%{http_code}" -X POST http://127.0.0.1:8792/types -d "{}")" = 401 ] && echo "codemode:http"
' 2>/dev/null)
for s in buildflow homeservice codemode; do
  case "$svc" in *"$s:proc"*) ;; *) red "services: $s process is not running"; continue;; esac
  echo "$svc" | grep -q "^$s:\(health\|http\)$" && green "services: $s running and answering (entrypoint; LC-03 supervisor pending)" || red "services: $s runs but does not answer"
done
[ "$(dc exec -T redis redis-cli ping 2>/dev/null | tr -d '\r')" = PONG ] && green "services: redis PONG ($(dc exec -T redis redis-cli config get appendonly | tr -d '\r' | tail -1 | sed 's/^/appendonly /'))" || red "services: redis not answering"
if dc ps --services --status running 2>/dev/null | grep -qx hermes; then
  dc exec -T bothq curl -fsS -m 5 http://hermes:8642/health >/dev/null 2>&1 && green "services: hermes gateway healthy" || red "services: hermes is running but not healthy"
fi

echo
echo "Summary: ${greens} green, ${yellows} yellow, ${reds} red"
[ "$reds" -eq 0 ]
