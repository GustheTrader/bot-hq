#!/bin/sh
# Auto-deploy by image tag (LC-18). Runs as the `updater` compose service (profile "autodeploy"), next to bothq.
#
# Every UPDATE_INTERVAL seconds: pull UPDATE_IMAGE (e.g. ghcr.io/gusthetrader/bot-hq:main) and compare its digest with
# the one bothq runs (BOTHQ_IMAGE in the deploy folder's .env, always pinned as repo@sha256:...). When it changed:
#   1. wait until Bot HQ is idle: the same rule as scripts/auto-deploy.mjs. The server writes deploy/activity.json
#      every 3 s ({at, busy}); three readings in a row 5 s apart must say busy 0. A file older than 15 s says nothing,
#      and then a server that is not healthy counts as idle (nothing to interrupt).
#   2. pin the new digest in .env and recreate bothq only (docker compose up -d --no-deps bothq);
#   3. wait for its health check and /api/health/services (every supervised service up); if it is not healthy within HEALTH_TIMEOUT, pin the previous digest again, recreate,
#      and never try that digest again (the next one on the tag is tried).
# State and the last result: deploy/updater.json on the data volume (beside activity.json).
# Only one updater checks at a time (flock on deploy/updater.lock: the always-on service and `deploy.sh update`). Before
# pinning, deploy/updater.pending records "<target> <previous>"; an updater that starts and finds it (it was stopped
# mid-deploy) finishes that deploy first: healthy keeps it, otherwise it rolls back as in step 3.
#
# Settings: UPDATE_IMAGE, UPDATE_INTERVAL (300), HEALTH_TIMEOUT (240), DEPLOY_DIR (/deploy: compose.yaml, .env, bothq.env), STATE_DIR (/state), UPDATER_ONCE=1 (one
# check, then exit). It waits for idle as long as it takes, logging every 10 min. Registry sign-in: the docker CLI's own (the deploy folder's .docker/, see deploy.sh).
set -u

IMAGE="${UPDATE_IMAGE:?UPDATE_IMAGE is required, e.g. ghcr.io/gusthetrader/bot-hq:main}"
INTERVAL="${UPDATE_INTERVAL:-300}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-240}"
DIR="${DEPLOY_DIR:-/deploy}"
STATE="${STATE_DIR:-/state}"
ENVF="$DIR/.env"
REPO="${IMAGE%:*}"
# The compose project this updater belongs to (its own container's label), so it recreates the right bothq.
PROJECT="${UPDATER_PROJECT:-$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$(hostname)" 2>/dev/null)}"
PROJECT="${PROJECT:-bothq}"

log() { echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) [updater] $*"; }
dc() { docker compose --project-directory "$DIR" -f "$DIR/compose.yaml" -p "$PROJECT" "$@"; }
pinned() { sed -n 's/^BOTHQ_IMAGE=//p' "$ENVF" 2>/dev/null | tail -1; }
# .env is bind-mounted on its own (the rest of the deploy folder is read-only here), so it is rewritten in place, not
# replaced by a rename: that keeps the file, its owner and its mode 600. A copy of the old one stays in the state folder.
pin() {
  cp "$ENVF" "$STATE/env.previous" 2>/dev/null
  { grep -v '^BOTHQ_IMAGE=' "$ENVF" 2>/dev/null; echo "BOTHQ_IMAGE=$1"; } > "$STATE/env.next" && cat "$STATE/env.next" > "$ENVF"
  rm -f "$STATE/env.next"
}
failed() { grep -qx "$1" "$STATE/updater.failed" 2>/dev/null; }
save() { # result detail
  printf '{"at":"%s","image":"%s","running":"%s","previous":"%s","result":"%s","detail":"%s"}\n' \
    "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$IMAGE" "$(pinned)" "${PREV:-}" "$1" "$2" > "$STATE/updater.json.tmp" \
    && mv "$STATE/updater.json.tmp" "$STATE/updater.json"
  log "$1: $2"
}
healthy_http() { wget -q -T 5 -O /dev/null "http://bothq:8797/api/health" 2>/dev/null; }

wait_idle() {
  quiet=0 waited=0
  while [ "$quiet" -lt 3 ]; do
    a=$(cat "$STATE/activity.json" 2>/dev/null)
    at=$(echo "$a" | sed -n 's/.*"at":\([0-9]*\).*/\1/p'); busy=$(echo "$a" | sed -n 's/.*"busy":\([0-9]*\).*/\1/p')
    now_ms=$(( $(date +%s) * 1000 ))
    if [ -n "$at" ] && [ $((now_ms - at)) -lt 15000 ]; then
      [ "${busy:-1}" = 0 ] && quiet=$((quiet + 1)) || quiet=0
    elif healthy_http; then quiet=0; else quiet=$((quiet + 1)); fi
    [ "$quiet" -ge 3 ] && break
    waited=$((waited + 5)); [ $((waited % 600)) = 0 ] && log "still waiting for Bot HQ to be idle (busy ${busy:-?})"
    sleep 5
  done
}

wait_healthy() { # digest
  t=0
  while [ "$t" -lt "$HEALTH_TIMEOUT" ]; do
    cid=$(dc ps -q bothq 2>/dev/null)
    if [ -n "$cid" ]; then
      img=$(docker inspect --format '{{.Config.Image}}' "$cid" 2>/dev/null)
      st=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null)
      # Healthy container AND every supervised service up (Build-flow, Home Service, Code Mode, Redis).
      [ "$img" = "$1" ] && [ "$st" = healthy ] && wget -q -T 5 -O /dev/null "http://bothq:8797/api/health/services" 2>/dev/null && return 0
    fi
    sleep 5; t=$((t + 5))
  done
  return 1
}

# The tag's current digest (pulls it), or empty with the reason saved.
resolve() {
  if ! docker pull -q "$IMAGE" >/dev/null 2>"$STATE/updater.pull.err"; then save pull-failed "$(head -c 300 "$STATE/updater.pull.err" | tr '\n"' '  ')"; return 1; fi
  target=$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE" | grep "^$REPO@" | head -1)
  [ -n "$target" ] || { save error "no digest for $IMAGE"; return 1; }
}

check() {
  resolve || return
  PREV=$(pinned)
  [ "$target" = "$PREV" ] && return
  if failed "$target"; then return; fi
  log "new image $target (running ${PREV:-none}); waiting until Bot HQ is idle"
  wait_idle
  # The wait can be long: deploy what the tag names NOW, not what it named before the wait.
  was=$target
  resolve || return
  if [ "$target" != "$was" ]; then
    log "the tag moved to $target while waiting"
    { [ "$target" = "$PREV" ] || failed "$target"; } && return
  fi
  echo "$target ${PREV:-}" > "$STATE/updater.pending"
  pin "$target"
  if dc up -d --no-deps --no-build bothq >"$STATE/updater.up.log" 2>&1 && wait_healthy "$target"; then
    rm -f "$STATE/updater.pending"
    save deployed "$target is healthy"
    return
  fi
  rollback "$target"
}

rollback() { # failed-target   (PREV is the digest to go back to)
  target=$1
  echo "$target" >> "$STATE/updater.failed"
  if [ -z "$PREV" ]; then save failed "$target did not come up healthy; nothing to roll back to"; return; fi
  pin "$PREV"
  dc up -d --no-deps --no-build bothq >>"$STATE/updater.up.log" 2>&1
  if wait_healthy "$PREV"; then save rolled-back "$target did not come up healthy within ${HEALTH_TIMEOUT}s; back on $PREV"
  else save rollback-unhealthy "$target failed and $PREV is not healthy either: look at the server"; fi
  rm -f "$STATE/updater.pending"
}

# An updater stopped mid-deploy left updater.pending: finish that deploy (keep it if healthy, else roll back).
resume() {
  [ -s "$STATE/updater.pending" ] || return 0
  read -r target PREV < "$STATE/updater.pending"
  if [ "$(pinned)" != "$target" ]; then rm -f "$STATE/updater.pending"; return 0; fi   # stopped before pinning: nothing changed
  log "resuming the interrupted deploy of $target (previous ${PREV:-none})"
  # Pinned but maybe not recreated yet: up is a no-op when bothq already runs that digest.
  if dc up -d --no-deps --no-build bothq >"$STATE/updater.up.log" 2>&1 && wait_healthy "$target"; then
    rm -f "$STATE/updater.pending"
    save deployed "$target is healthy (deploy resumed after a restart)"
  else
    rollback "$target"
  fi
}

mkdir -p "$STATE"
# One updater at a time (the always-on service and `deploy.sh update`): each check, and the resume, runs under an
# exclusive lock on the state folder, so a second updater waits for the first one's check to finish.
exec 9>>"$STATE/updater.lock"
locked() { flock -n 9 || { log "another updater is checking; waiting for it"; flock 9; }; "$@"; flock -u 9; }
log "following $IMAGE for compose project $PROJECT every ${INTERVAL}s"
locked resume
while true; do
  locked check
  [ "${UPDATER_ONCE:-0}" = 1 ] && exit 0
  sleep "$INTERVAL"
done
