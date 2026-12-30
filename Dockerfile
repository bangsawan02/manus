
# --- Base bersama: Ubuntu 22.04 (Jammy) + Node.js 22 tarball resmi ---
# Tag node:*_jammy sudah tidak diterbitkan Docker Hub untuk Node 22,
# jadi base-nya ubuntu:22.04 ter-pin digest dan Node dipasang dari
# tarball resmi nodejs.org (versi + SHA-256 per arsitektur dipatok di
# sini; bila NODE_VERSION dinaikkan, SHA-256-nya wajib diganti juga).
# Stage nodebase ini dipakai ulang oleh stage build dan runtime.
FROM mirror.gcr.io/library/ubuntu:22.04@sha256:f8094bc50f643efc04935a4bc01e4050c7e117cfaefc6653c8215aa876f7762f AS nodebase
ARG TARGETARCH
ARG NODE_VERSION=22.24.0
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) node_arch=x64;   node_sha256=d97f6cf3dcda8aac8401ffc168b0e6b6debb387a10816752e40e4bc88de33fa2 ;; \
      arm64) node_arch=arm64; node_sha256=2c80687029b236cb3db838be270e061391b6cee0bf32ac9aa303a3f15c405152 ;; \
      *) echo "Unsupported Docker target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    rm -rf /var/lib/apt/lists/*; \
    curl -fsSL --retry 3 --output /tmp/node.tar.xz \
      "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    printf '%s  %s\n' "$node_sha256" /tmp/node.tar.xz | sha256sum --check --status; \
    tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1; \
    rm -f /tmp/node.tar.xz; \
    id node >/dev/null 2>&1 || useradd --create-home --uid 1000 --shell /bin/bash node; \
    node --version; npm --version

# --- Stage 1: build gateway TypeScript (server.ts -> dist/server.js) ---
FROM nodebase AS build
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
FROM nodebase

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
# ca-certificates + curl sudah ada dari stage nodebase; di sini hanya unzip
# (dipakai melepas arsip Xray di bawah).
RUN apt-get update \
    && apt-get install -y --no-install-recommends unzip \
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
