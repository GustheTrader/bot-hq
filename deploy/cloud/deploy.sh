#!/usr/bin/env bash
# Bot HQ cloud workspace on a Linux server with Docker (LC-18).
#
#   deploy.sh install   first time: checks Docker, copies the compose file and updater out of the image, writes the
#                       settings files if missing, pulls, starts, waits for health. Safe to re-run.
#   deploy.sh update    move to the newest digest of the followed tag now (same idle wait, health check and rollback
#                       as the automatic updater; it runs that updater once)
#   deploy.sh status    what runs, which digest, the updater's last result
#   deploy.sh logs      follow the logs
#
# Settings (environment, first install; stored in <dir>/.env afterwards):
#   BOTHQ_DIR        where the deployment lives            (/opt/bothq)
#   UPDATE_IMAGE     the image tag to run and follow       (ghcr.io/gusthetrader/bot-hq:main)
#   BOTHQ_HTTP_PORT  host port                             (8797)
#   BOTHQ_BIND       host address to publish on            (127.0.0.1: put a tunnel or proxy in front)
#   AUTODEPLOY       1 = run the updater service           (1; it holds the host's Docker socket, see compose.yaml)
#   WITH_HERMES      1 = run the primary bot's Hermes      (0)
#   BOTHQ_PROJECT    compose project name                  (bothq)
#   BOTHQ_DOMAIN     with it, Caddy serves hq./buildflow./homeservice.<domain> on 80/443 with TLS (LC-17)
#   GHCR_USER / GHCR_TOKEN   registry sign-in when the package is private (a token with read:packages)
set -euo pipefail

DIR="${BOTHQ_DIR:-/opt/bothq}"
say() { printf '== %s\n' "$*"; }
die() { printf 'deploy.sh: %s\n' "$*" >&2; exit 1; }
dc() { docker compose --project-directory "$DIR" -f "$DIR/compose.yaml" "$@"; }
envget() { sed -n "s/^$1=//p" "$DIR/.env" 2>/dev/null | tail -1; }
envset() { touch "$DIR/.env"; grep -v "^$1=" "$DIR/.env" > "$DIR/.env.tmp" || true; echo "$1=$2" >> "$DIR/.env.tmp"; mv "$DIR/.env.tmp" "$DIR/.env"; }

checks() {
  command -v docker >/dev/null || die "Docker is not installed (https://docs.docker.com/engine/install/)."
  docker info >/dev/null 2>&1 || die "Docker is not running, or this user may not use it (try sudo, or add the user to the docker group)."
  docker compose version >/dev/null 2>&1 || die "Docker Compose v2 is missing (the docker-compose-plugin package)."
}

# The container's own health check (curl inside the image against its /api/health): right whatever BOTHQ_BIND is,
# and the host needs no curl.
wait_health() {
  local cid st
  for _ in $(seq 1 90); do
    cid="$(dc ps -q bothq 2>/dev/null)"
    st="$([ -n "$cid" ] && docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$cid" 2>/dev/null)"
    if [ "$st" = healthy ]; then say "Bot HQ is healthy (published on $(envget BOTHQ_BIND):$(envget BOTHQ_HTTP_PORT))"; return 0; fi
    sleep 2
  done
  dc ps; die "Bot HQ did not become healthy within 3 minutes: deploy.sh logs"
}

install() {
  checks
  mkdir -p "$DIR/.docker"; chmod 700 "$DIR/.docker"
  local image="${UPDATE_IMAGE:-$(envget UPDATE_IMAGE)}"; image="${image:-ghcr.io/gusthetrader/bot-hq:main}"
  if [ -n "${GHCR_TOKEN:-}" ]; then
    say "Signing in to ghcr.io (kept in $DIR/.docker for the updater)"
    printf '%s' "$GHCR_TOKEN" | DOCKER_CONFIG="$DIR/.docker" docker login ghcr.io -u "${GHCR_USER:?GHCR_USER is needed with GHCR_TOKEN}" --password-stdin >/dev/null
  fi
  say "Pulling $image"
  DOCKER_CONFIG="$DIR/.docker" docker pull -q "$image" >/dev/null || die "could not pull $image (private package? set GHCR_USER and GHCR_TOKEN)"
  # From here on this script uses the same sign-in as the updater.
  [ -f "$DIR/.docker/config.json" ] && export DOCKER_CONFIG="$DIR/.docker"
  local digest; digest="$(docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "$image" | grep "^${image%:*}@" | head -1 || true)"
  [ -n "$digest" ] || die "no registry digest for $image"

  say "Taking the compose file and the updater from the image"
  local cid; cid="$(docker create "$digest")"
  for f in compose.yaml updater.sh bothq.env.example deploy.sh Caddyfile; do docker cp -q "$cid:/app/deploy/$f" "$DIR/$f"; done
  docker rm -f "$cid" >/dev/null
  chmod 755 "$DIR/updater.sh" "$DIR/deploy.sh"

  [ -n "$(envget BOTHQ_IMAGE)" ] || envset BOTHQ_IMAGE "$digest"
  envset UPDATE_IMAGE "$image"
  [ -n "$(envget BOTHQ_HTTP_PORT)" ] || envset BOTHQ_HTTP_PORT "${BOTHQ_HTTP_PORT:-8797}"
  [ -n "$(envget BOTHQ_BIND)" ] || envset BOTHQ_BIND "${BOTHQ_BIND:-127.0.0.1}"
  [ -n "${BOTHQ_PROJECT:-}" ] && envset COMPOSE_PROJECT_NAME "$BOTHQ_PROJECT"
  if [ -z "$(envget COMPOSE_PROFILES)" ]; then
    local p=""; [ "${AUTODEPLOY:-1}" = 1 ] && p="autodeploy"; [ "${WITH_HERMES:-0}" = 1 ] && p="${p:+$p,}hermes"
    [ -n "${BOTHQ_DOMAIN:-}" ] && p="${p:+$p,}caddy" && envset BOTHQ_DOMAIN "$BOTHQ_DOMAIN"
    envset COMPOSE_PROFILES "$p"
  fi
  chmod 600 "$DIR/.env"

  # First run: the settings above are kept in .env; the app's own settings must be filled in before anything starts.
  if [ ! -f "$DIR/bothq.env" ]; then
    (umask 077; cp "$DIR/bothq.env.example" "$DIR/bothq.env")
    say "Wrote $DIR/bothq.env from the template: fill in SERVER_URL/APP_URL and COMPOSIO_API_KEY, then run: deploy.sh install"
    exit 0
  fi

  say "Starting"
  dc up -d --no-build
  wait_health
  status
}

update() {
  checks
  [ -f "$DIR/compose.yaml" ] || die "not installed in $DIR (deploy.sh install)"
  say "Checking $(envget UPDATE_IMAGE) once (waits until Bot HQ is idle, rolls back if unhealthy)"
  dc --profile autodeploy run --rm --no-deps -e UPDATER_ONCE=1 updater
  status
}

status() {
  dc ps --format 'table {{.Service}}\t{{.Status}}\t{{.Image}}'
  echo "pinned: $(envget BOTHQ_IMAGE)"
  dc exec -T bothq cat /data/deploy/updater.json 2>/dev/null || echo "updater: no result yet"
}

case "${1:-}" in
  install) install ;;
  update) update ;;
  status) status ;;
  logs) dc logs -f --tail 100 ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
