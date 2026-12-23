# syntax=docker/dockerfile:1

# Tabdock runs its TypeScript sources directly (Node strips the types), so there is no build stage.
FROM node:24-bookworm-slim

# Space-separated list for `playwright-core install`. Examples:
#   --build-arg BROWSERS="chromium firefox webkit"
#   --build-arg BROWSERS="chromium chrome msedge"     (chrome and msedge exist for amd64 only)
ARG BROWSERS="chromium"

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/opt/browsers

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

# Browsers with their system libraries, an encoder for recordings, an init process, and fonts for
# CJK text and emoji so screenshots of such pages are not rows of empty boxes.
RUN npx playwright-core install --with-deps ${BROWSERS} \
    && apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg tini fonts-noto-cjk fonts-noto-color-emoji \
    && rm -rf /var/lib/apt/lists/* \
    && chmod -R a+rX /opt/browsers

COPY LICENSE NOTICE README.md ./
COPY src ./src

RUN useradd --create-home --uid 10001 --shell /usr/sbin/nologin tabdock \
    && mkdir -p /data \
    && chown tabdock:tabdock /data

USER tabdock

# The browser's own sandbox needs kernel features that the default container profile withholds,
# so the image turns it off and relies on the container as the boundary. To keep the sandbox, run
# with a seccomp profile that allows user namespaces and override DEFAULT_LAUNCH_ARGS to "[]".
ENV HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    DOWNLOAD_DIR=/data/downloads \
    DEFAULT_LAUNCH_ARGS='["--no-sandbox"]'

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/active').then((r) => process.exit(r.status === 204 ? 0 : 1), () => process.exit(1))"

ENTRYPOINT ["tini", "--", "node", "src/index.ts"]
