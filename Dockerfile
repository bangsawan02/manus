# syntax=docker/dockerfile:1

# --- Stage 1: build gateway TypeScript (server.ts -> dist/server.js) ---
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY tsconfig.json server.ts ./
RUN npm run build

# --- Stage 2: runtime ---
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    OPENCODE_PORT=4096 \
    OPENCODE_WORKSPACE=/workspace \
    OPENCODE_DATA_HOME=/workspace/data \
    XFCE_ENABLED=true \
    KASMVNC_PORT=6901 \
    XRAY_ENABLED=true \
    XRAY_PORT=10000 \
    XRAY_WS_PATH=/xray \
    FREEROOT_ROOTFS=/opt/freeroot/rootfs \
    FREEROOT_SHARED_WORKSPACE=/workspace

WORKDIR /app
COPY package.json package-lock.json ./
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl debian-archive-keyring debootstrap gnupg proot=5.1.0-1.3 tar unzip wget xz-utils \
    && rm -rf /var/lib/apt/lists/* \
    && npm ci --omit=dev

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

# --- KasmVNC (paket .deb Debian Bookworm, diverifikasi SHA-256) ---
ARG KASMVNC_VERSION=1.5.2
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) kasm_sha256=5f4bfda43e89178782eac37ae463b1d95d16ac5e45da8b7989ec75404e764993 ;; \
      arm64) kasm_sha256=b847429cbcf95736fdd5c3be682eea38cae4d689f012eec9c2d5f221b175d1c2 ;; \
      *) echo "Unsupported Docker target architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl --fail --location --silent --show-error \
      "https://github.com/kasmtech/KasmVNC/releases/download/v${KASMVNC_VERSION}/kasmvncserver_debian_bookworm_${KASMVNC_VERSION}_${TARGETARCH}.deb" \
      --output /tmp/kasmvnc.deb; \
    printf '%s  %s\n' "$kasm_sha256" /tmp/kasmvnc.deb | sha256sum --check --status

# --- Rootfs Debian 12 (Bookworm) untuk proot ---
RUN debootstrap --variant=minbase bookworm /opt/freeroot/rootfs https://deb.debian.org/debian \
    && printf '%s\n' 'APT::Sandbox::User "root";' > /opt/freeroot/rootfs/etc/apt/apt.conf.d/99-proot \
    && printf '%s\n' '#!/bin/sh' 'exit 101' > /opt/freeroot/rootfs/usr/sbin/policy-rc.d \
    && chmod +x /opt/freeroot/rootfs/usr/sbin/policy-rc.d

# --- Install XFCE + Firefox ESR ke dalam rootfs Debian proot ---
RUN proot \
      --rootfs=/opt/freeroot/rootfs \
      -0 \
      -w /root \
      -b /dev \
      -b /proc \
      -b /sys \
      -b /etc/resolv.conf \
      /usr/bin/env DEBIAN_FRONTEND=noninteractive HOME=/root /bin/bash -lc '\
        set -eux; \
        apt-get update; \
        apt-get install -y --no-install-recommends \
          ca-certificates curl dbus-x11 firefox-esr \
          fonts-noto fonts-noto-color-emoji gnupg \
          mousepad ristretto ssl-cert \
          xfce4 xfce4-taskmanager xfce4-terminal xdg-utils; \
        apt-get clean; \
        rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb'

# --- Install KasmVNC ke dalam rootfs proot ---
RUN proot \
      --rootfs=/opt/freeroot/rootfs \
      -0 \
      -w /root \
      -b /dev \
      -b /proc \
      -b /sys \
      -b /etc/resolv.conf \
      -b /tmp/kasmvnc.deb:/tmp/kasmvnc.deb \
      /usr/bin/env DEBIAN_FRONTEND=noninteractive HOME=/root /bin/bash -lc '\
        set -eux; \
        apt-get install -y --no-install-recommends /tmp/kasmvnc.deb; \
        apt-get clean; \
        rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb'
RUN rm -f /tmp/kasmvnc.deb

# --- User desktop "kasm" (uid 1000) di dalam rootfs proot ---
RUN proot \
      --rootfs=/opt/freeroot/rootfs \
      -0 \
      -w /root \
      -b /dev \
      -b /proc \
      -b /sys \
      /usr/bin/env HOME=/root /bin/bash -lc '\
        set -eux; \
        id kasm >/dev/null 2>&1 || useradd --create-home --uid 1000 --shell /bin/bash kasm; \
        usermod -aG ssl-cert kasm 2>/dev/null || adduser kasm ssl-cert; \
        mkdir -p /home/kasm/.vnc /home/kasm/.config/xfce4 /home/kasm/Desktop'

# Konfigurasi desktop: KasmVNC, sesi XFCE, browser default Firefox ESR.
COPY --chown=1000:1000 xfce/kasmvnc.yaml /opt/freeroot/rootfs/home/kasm/.vnc/kasmvnc.yaml
COPY --chown=1000:1000 xfce/xstartup /opt/freeroot/rootfs/home/kasm/.vnc/xstartup
COPY --chown=1000:1000 xfce/helpers.rc /opt/freeroot/rootfs/home/kasm/.config/xfce4/helpers.rc
COPY xfce-start.sh /opt/freeroot/rootfs/usr/local/bin/xfce-start
RUN chmod 755 /opt/freeroot/rootfs/home/kasm/.vnc/xstartup /opt/freeroot/rootfs/usr/local/bin/xfce-start \
    && touch /opt/freeroot/rootfs/home/kasm/.vnc/.de-was-selected \
    && cp -f /opt/freeroot/rootfs/usr/share/applications/firefox-esr.desktop \
            /opt/freeroot/rootfs/home/kasm/Desktop/firefox-esr.desktop 2>/dev/null || true; \
    mkdir -p /opt/freeroot/rootfs/root /opt/freeroot/rootfs/tmp /opt/freeroot/rootfs/workspace \
             /workspace /workspace/data/opencode /workspace/data/config/opencode; \
    chown -R 1000:1000 /opt/freeroot/rootfs/home/kasm; \
    chown -R node:node /app /workspace /home/node

COPY proot-start.sh /usr/local/bin/proot-start
RUN chmod 755 /usr/local/bin/proot-start
USER node
RUN proot \
    --rootfs=/opt/freeroot/rootfs \
    -0 \
    -w /root \
    -b /dev \
    -b /proc \
    -b /sys \
    -b /etc/resolv.conf \
    -b /workspace:/workspace \
    /usr/bin/env HOME=/root USER=root LOGNAME=root /usr/bin/bash -lc \
      'test -d /workspace && test "$HOME" = /root && test -x /usr/bin/kasmvncserver && test -x /usr/bin/firefox-esr && command -v startxfce4 >/dev/null'
EXPOSE 3000
ENTRYPOINT ["node", "dist/server.js"]
