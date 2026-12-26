# Luma relay — full Live conversation WebSocket relay.
# Base pinned to a specific version (oven/bun:1.5.0-alpine verified to
# exist on Docker Hub, 2026-12-12). No secrets or .env in the image:
# configuration arrives via env_file / environment at run time only.
FROM oven/bun:1.5.0-alpine

# Exact source SHA for /healthz+/readyz deploy verification.
# Pass: docker build --build-arg LUMA_BUILD_SHA=$(git rev-parse HEAD)
ARG LUMA_BUILD_SHA=unknown
# Baked (not runtime) name: a stale LUMA_BUILD_SHA in the runtime
# env_file can never override the image's exact build identity.
ENV LUMA_BUILD_SHA_BAKED=${LUMA_BUILD_SHA}

ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    BUN_RUNTIME_TRANSPILER_CACHE_PATH=0

WORKDIR /app

# Pi agent (Step 1): needs Node >=20.6; bun image has none, so add
# Alpine nodejs+npm and pin Pi. Provider config is written per-task
# at runtime (models.json, key via env-var name) — no secrets here.
# util-linux: real unshare/setpriv for Pi OS isolation
# (busybox applets lack --map-root-user / capability-drop flags).
RUN apk add --no-cache nodejs npm util-linux \
 && unshare --version && setpriv --version \
 && npm install -g @mariozechner/pi-coding-agent@0.73.1 \
 && npm cache clean --force \
 && pi --version

# Runtime needs only package.json + src/ (no dependencies, no build step).
# chown + chmod: source checkouts may carry restrictive modes (660/770)
# that the non-root runtime user cannot read (EACCES on halotec,
# 2026-12-12); normalize ownership/permissions in the image.
COPY --chown=bun:bun package.json ./
COPY --chown=bun:bun src ./src
RUN chmod -R a+rX /app

# oven/bun already provides the non-root "bun" user.
USER bun

EXPOSE 8787

# Healthcheck via Bun itself (no curl/wget dependency in the image).
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["bun", "run", "src/main.ts"]
