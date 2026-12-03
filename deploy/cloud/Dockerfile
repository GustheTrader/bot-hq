# syntax=docker/dockerfile:1.7
#
# Bot HQ cloud image (LC-16): ONE app container with
#   - Bot HQ (server + built web app)                  :8797
#   - Build-flow backend + office web app + crew app   127.0.0.1:3320   (GustheTrader/Build-flow @ BUILDFLOW_REF)
#   - Home Service Team (Sierra Home Pros)             127.0.0.1:3410   (GustheTrader/SierraHomePro @ HOMESERVICE_REF)
#   - Code Mode executor (wrangler dev / workerd)      127.0.0.1:8792
# Bot HQ's supervisor starts and watches the three apps (SERVICES in /data/config.json, default config.cloud.json).
# Redis runs in its own container (see compose.yaml), watched only. All state lives under DATA_DIR=/data (one volume).
#
# Build from the repo root:
#   docker build -f deploy/cloud/Dockerfile -t bothq:dev .
# Options (build args):
#   BUILDFLOW_REF / HOMESERVICE_REF   full commit shas of the two app repos (public on GitHub)
#   BOTHQ_REVISION                    the bot-hq commit, shown in HQ activity (the deploy script passes it)
#   WITH_DESKTOP=1                    adds the bot-screen stack (Xvfb, x11vnc, websockify, xfwm4, Chromium): +~450 MB
#   WITH_HARNESSES=1                  adds the ACP agent adapters (Codex, Claude Code, Pi, OpenCode), same pins as Zo
#
# Debian (glibc), not Alpine: workerd (Code Mode) and Chromium need glibc. Node 22 is what Zo runs; the web app's
# Vite needs >= 22.12 and Home Service's server needs tsx, both fine on 22.23.

ARG NODE_IMAGE=node:22.23.5-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb

# ---------------------------------------------------------------- sources of the two embedded apps
FROM ${NODE_IMAGE} AS fetch
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends git ca-certificates >/dev/null && rm -rf /var/lib/apt/lists/*
ARG BUILDFLOW_REPO=https://github.com/GustheTrader/Build-flow.git
ARG BUILDFLOW_REF=ee9f88b4ead7715c34df8819a731e5a2555b8460
ARG HOMESERVICE_REPO=https://github.com/GustheTrader/SierraHomePro.git
ARG HOMESERVICE_REF=c556eca24af4d3b9b64dfed039788fa7e14f7ca6
# Fetch exactly one commit by sha (no branch names: the image must be reproducible).
RUN set -eu; \
    get() { mkdir -p "$1" && cd "$1" && git init -q && git remote add origin "$2" \
            && git fetch -q --depth 1 origin "$3" && git checkout -q FETCH_HEAD \
            && test "$(git rev-parse HEAD)" = "$3" && rm -rf .git; }; \
    get /src/buildflow "$BUILDFLOW_REPO" "$BUILDFLOW_REF"; \
    get /src/homeservice "$HOMESERVICE_REPO" "$HOMESERVICE_REF"

# ---------------------------------------------------------------- Build-flow: backend, office app, crew phone app
FROM ${NODE_IMAGE} AS buildflow
WORKDIR /bf/backend
COPY --from=fetch /src/buildflow/BuildFlow/construction-platform/backend/ ./
RUN npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund
WORKDIR /bf/frontend
COPY --from=fetch /src/buildflow/BuildFlow/construction-platform/construction-platform-frontend/ ./
# The office app runs embedded under Bot HQ at /buildflow/ (Bot HQ signs people in and adds the service key);
# the crew app is served by the backend at /field/ (FIELD_DIST). BUILD_MODE=prod drops the dev-only source tags.
RUN npm install -g --no-audit --no-fund pnpm@9.15.9 \
 && pnpm install --frozen-lockfile \
 && VITE_EMBEDDED=1 VITE_API_URL=/buildflow/api/v1 BUILD_MODE=prod npx vite build --base /buildflow/ --outDir dist-bothq \
 && npx vite build --config vite.field.config.ts \
 && test -f dist-bothq/index.html && test -f dist-field/field.html

# ---------------------------------------------------------------- Home Service Team
FROM ${NODE_IMAGE} AS homeservice
WORKDIR /hs
COPY --from=fetch /src/homeservice/ ./
# GEMINI_API_KEY is deliberately absent: vite.config.ts would bake it into the public bundle.
# tsx runs its server (config.cloud.json) and is one of its dependencies, so the prune keeps it; the test fails the
# build if a new HOMESERVICE_REF ever moves it to devDependencies.
RUN npm ci --no-audit --no-fund \
 && npx vite build --base /homeservice/ \
 && npm prune --omit=dev --no-audit --no-fund \
 && test -x node_modules/.bin/tsx \
 && rm -rf .env* api vercel.json bun.lock

# ---------------------------------------------------------------- Code Mode executor (wrangler + workerd stay: they run it)
FROM ${NODE_IMAGE} AS codemode
WORKDIR /codemode
COPY codemode/package.json codemode/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY codemode/ ./

# ---------------------------------------------------------------- Bot HQ: build
FROM ${NODE_IMAGE} AS hq-build
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 make g++ >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY server/ server/
COPY web/ web/
RUN npm run build -w server && npm run build -w web

# ---------------------------------------------------------------- Bot HQ: production dependencies only
FROM ${NODE_IMAGE} AS hq-deps
RUN apt-get update -qq && apt-get install -y -qq --no-install-recommends python3 make g++ >/dev/null && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev -w server --no-audit --no-fund \
 && node -e "new (require('better-sqlite3'))(':memory:').prepare('select 1').get()"

# ---------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ARG WITH_DESKTOP=0
ARG WITH_HARNESSES=0
RUN set -eu; apt-get update -qq; \
    apt-get install -y -qq --no-install-recommends tini ca-certificates curl git openssh-client procps >/dev/null; \
    if [ "$WITH_DESKTOP" = 1 ]; then \
      apt-get install -y -qq --no-install-recommends xvfb x11vnc websockify xfwm4 chromium imagemagick xdotool fonts-dejavu-core >/dev/null; \
    fi; \
    rm -rf /var/lib/apt/lists/*
RUN if [ "$WITH_HARNESSES" = 1 ]; then \
      npm install -g --no-audit --no-fund @openai/codex@0.169.0 @earendil-works/pi-coding-agent@1.5.2 opencode-ai@1.19.5 \
        @agentclientprotocol/codex-acp@1.10.0 @agentclientprotocol/claude-agent-acp@0.56.0 pi-acp@0.0.34 \
      && npm cache clean --force; \
    fi

WORKDIR /app
COPY --from=hq-deps   --chown=root:root /app/node_modules           node_modules
COPY --from=hq-build  /app/package.json                             package.json
COPY --from=hq-build  /app/server/package.json                      server/package.json
COPY --from=hq-build  /app/server/dist                              server/dist
COPY --from=hq-build  /app/server/skill-packs.json                  server/skill-packs.json
COPY --from=hq-build  /app/server/box                               server/box
COPY --from=hq-build  /app/server/scripts/pi-trusted                server/scripts/pi-trusted
COPY --from=hq-build  /app/web/dist                                 web/dist
COPY --from=hq-build  /app/web/src/avatar/shapes.gen.ts             web/src/avatar/shapes.gen.ts
COPY --from=buildflow /bf/backend/package.json                      buildflow/backend/package.json
COPY --from=buildflow /bf/backend/dist                              buildflow/backend/dist
COPY --from=buildflow /bf/backend/node_modules                      buildflow/backend/node_modules
COPY --from=buildflow /bf/frontend/dist-bothq                       buildflow/web
COPY --from=buildflow /bf/frontend/dist-field                       buildflow/field
COPY --from=homeservice /hs                                         homeservice
COPY --from=codemode  /codemode                                     codemode
COPY deploy/cloud/entrypoint.sh /usr/local/bin/bothq-entrypoint
COPY deploy/cloud/hermes-setup.mjs /app/deploy/hermes-setup.mjs
# What deploy.sh copies out of the image onto a server: the compose file, the updater and the settings template.
COPY deploy/cloud/compose.yaml deploy/cloud/updater.sh deploy/cloud/bothq.env.example deploy/cloud/deploy.sh deploy/cloud/config.cloud.json deploy/cloud/Caddyfile /app/deploy/

ARG BOTHQ_REVISION=
# Everything the server keeps follows DATA_DIR (runtime profile, docs/PROFILE.md). HOME is on the volume too, so the
# agent CLIs' own sign-ins (~/.codex, ~/.claude, ~/.config/gh, wrangler's config) survive a new container.
# Code Mode's local state and miniflare's cache live under /data/codemode.
RUN set -eu; \
    if [ -n "$BOTHQ_REVISION" ]; then echo "$BOTHQ_REVISION" > server/dist/REVISION; fi; \
    ln -s /data/codemode/dev.vars codemode/.dev.vars; \
    ln -s /data/codemode/wrangler codemode/.wrangler; \
    ln -s /data/codemode/mf codemode/node_modules/.mf; \
    install -d -o node -g node -m 0700 /data; \
    chmod 0755 /usr/local/bin/bothq-entrypoint

ENV NODE_ENV=production \
    MODE=cloud \
    DATA_DIR=/data \
    HOME=/data/home \
    PORT=8797 \
    HOST=0.0.0.0 \
    WRANGLER_SEND_METRICS=false

USER node
WORKDIR /app/server
VOLUME ["/data"]
EXPOSE 8797
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s --retries=4 \
  CMD curl -fsS http://127.0.0.1:${PORT}/api/health >/dev/null || exit 1
ENTRYPOINT ["tini", "-g", "--", "bothq-entrypoint"]
