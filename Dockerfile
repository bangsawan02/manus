
# --- Stage 1: build gateway TypeScript (server.ts -> dist/server.js) ---
FROM mirror.gcr.io/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json server.ts ./
RUN npm run build
# Pangkas devDependencies dan paket platform @opencode/cli tak terpakai
# SEKALI di stage build ini. node_modules hasil pangkasan inilah yang
# disalin ke runtime stage — runtime stage tidak menjalankan `npm ci`
# sama sekali, dan cold start instance juga tidak (dependencies utama,
# termasuk OpenCode, baked ke image; self-install runtime hanya untuk
# tool tambahan/desktop, bukan dependency aplikasi).
RUN npm prune --omit=dev \
    && rm -rf /app/node_modules/@opencode/cli-* \
    && /app/node_modules/.bin/opencode --version

# --- Stage 2: runtime ---
FROM mirror.gcr.io/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

ENV NODE_ENV=production \
    PORT=3000 \
    OPENCODE_PORT=4096 \
    OPENCODE_WORKSPACE=/workspace \
    OPENCODE_DATA_HOME=/workspace/data \
    XRAY_ENABLED=true \
    XRAY_PORT=10000 \
    XRAY_WS_PATH=/xray \
    XRAY_TRANSPORT=ws \
    XRAY_BLOCK_PRIVATE=true \
    XRAY_BIN=/usr/local/bin/xray \
    SELFINSTALL_APT="sudo procps git" \
    SELFINSTALL_NPM="" \
    SELFINSTALL_DESKTOP=auto

WORKDIR /app
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl unzip \
    && rm -rf /var/lib/apt/lists/*

# Dependencies produksi + hasil compile disalin dari stage build.
# TIDAK ada `npm ci` di runtime stage maupun saat cold start.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist

# --- Xray-core (VLESS untuk NekoBox, di-route gateway di /xray) ---
ARG TARGETARCH
ARG XRAY_VERSION=v26.12.22
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) xray_arch=64;        xray_sha256=70d9c5eaee8950b117c1a00ee118ae1e65d3bfd4217c7447a4b37b0cb9d7d34e ;; \
      arm64) xray_arch=arm64-v8a; xray_sha256=8285bb6947cd549abdee391ec022860bdf1230a410b4fc57bd2ecbedbe9c4bd6 ;; \
      *) echo "Unsupported Docker target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --silent --show-error \
      "https://github.com/XTLS/Xray-core/releases/download/${XRAY_VERSION}/Xray-linux-${xray_arch}.zip" \
      --output /tmp/xray.zip; \
    printf '%s  %s\n' "$xray_sha256" /tmp/xray.zip | sha256sum --check --status; \
    rm -rf /tmp/xray && mkdir -p /tmp/xray; \
    unzip -q /tmp/xray.zip -d /tmp/xray; \
    install -m 0755 /tmp/xray/xray /usr/local/bin/xray; \
    rm -rf /tmp/xray.zip /tmp/xray; \
    xray version

RUN mkdir -p /workspace /workspace/data/opencode /workspace/data/config/opencode \
    && chown -R node:node /workspace

# --- Boot-time self-install (runtime, BUKAN saat build) ---
# Script hanya DISALIN ke image di sini — tidak dijalankan saat build,
# jadi waktu publish/build tidak bertambah berarti. Eksekusinya terjadi
# di entrypoint setiap instance baru lahir (cold start), lalu
# `exec node dist/server.js` mengambil alih sebagai PID 1.
# COPY ditaruh paling akhir (setelah semua RUN berat) supaya edit script
# tidak membatalkan cache layer npm ci / download Xray.
# Container SENGAJA tetap root: self-install apt saat boot membutuhkan
# root. Lihat bagian "Root container" di README.md untuk konsekuensinya.
COPY scripts/entrypoint.sh scripts/selfinstall.sh scripts/install-desktop.sh scripts/xfce-start.sh ./scripts/
COPY xfce/ ./xfce/
RUN chmod +x scripts/entrypoint.sh scripts/selfinstall.sh scripts/install-desktop.sh scripts/xfce-start.sh xfce/xstartup
USER root
EXPOSE 3000
ENTRYPOINT ["sh", "scripts/entrypoint.sh"]
