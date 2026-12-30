#!/bin/sh
# Install desktop stack: XFCE + KasmVNC + Chrome + Playwright (Chromium).
#
# SENGAJA TIDAK diinstall di sini: Xray dan OpenCode. Keduanya sudah baked
# ke image saat docker build (Xray-core diunduh+diverifikasi SHA-256 dan
# @opencode/cli via `npm ci` di Dockerfile) dan selalu tersedia tanpa
# install runtime apa pun. Script ini HANYA memasang stack desktop
# tambahan, yang sengaja tidak dibakar ke image supaya image ramping
# dan install-nya bisa terjadi setelah publish (lihat pemicu di bawah).
#
# Pemicu install (salah satu):
# - Boot instance, bila SELFINSTALL_DESKTOP=1 (dipanggil selfinstall.sh).
# - Lazily saat rute /xfce pertama kali diakses setelah Basic Auth
#   (server.ts mem-spawn script ini sekali, lalu menyajikan halaman
#   "sedang diinstall" sampai selesai). Default mode SELFINSTALL_DESKTOP
#   adalah "auto" = hanya jalur malas ini; set "0" untuk menonaktifkan
#   desktop sepenuhnya.
#
# Sifat: idempotent per instance (marker /tmp), non-interaktif, dan
# butuh root (apt). Ingat keterbatasan hosting: stack ini berukuran
# orde >1 GB dan sesi XFCE+Chrome itu berat — jauh di atas spesifikasi
# 512 MB RAM instance Manus Autoscale/Reserved. Di ruang sekecil itu
# install kemungkinan gagal/OOM (tercatat di log, gateway tetap jalan);
# desktop ini realistis di Docker host mesin sendiri / VPS / Cloud Run
# dengan RAM memadai. Lihat README.md bagian Desktop XFCE.
set -eu

log() {
  printf '[install-desktop] %s %s\n' "$(date -u +%FT%TZ 2>/dev/null || printf 'boot')" "$*"
}

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ARCH=$(dpkg --print-architecture)
KASMVNC_VERSION="${KASMVNC_VERSION:-1.5.2}"
PLAYWRIGHT_VERSION="${PLAYWRIGHT_VERSION:-1.66.1}"
NPM_PREFIX_DIR="${SELFINSTALL_NPM_PREFIX:-/workspace/selfinstall}"
PLAYWRIGHT_BROWSERS_PATH="${PLAYWRIGHT_BROWSERS_PATH:-$NPM_PREFIX_DIR/ms-playwright}"
export PLAYWRIGHT_BROWSERS_PATH

SIG=$(printf '%s|%s|%s|%s' "$ARCH" "$KASMVNC_VERSION" "$PLAYWRIGHT_VERSION" "$PLAYWRIGHT_BROWSERS_PATH" | sha256sum | cut -c1-16)
MARKER="/tmp/.opencweb-desktop-installed-$SIG"
if [ -f "$MARKER" ]; then
  log "sudah terpasang di instance ini (marker $MARKER), dilewati"
  exit 0
fi

if [ "$(id -u)" != "0" ]; then
  echo "[install-desktop] PERINGATAN: script ini membutuhkan root (apt)" >&2
  exit 1
fi

export DEBIAN_FRONTEND=noninteractive

# --- 1. XFCE + dependensi sesi ---
log "apt: XFCE dan dependensinya (amd64/arm64: $ARCH)"
apt-get update
# Word-splitting APT_DESKTOP_PACKAGES disengaja.
APT_DESKTOP_PACKAGES="xfce4 xfce4-taskmanager xfce4-terminal dbus-x11 xdg-utils ca-certificates curl unzip fonts-liberation"
# shellcheck disable=SC2086
apt-get install -y --no-install-recommends $APT_DESKTOP_PACKAGES

# --- 2. User desktop "kasm" (uid 1001; 1000 sudah dipakai user node) ---
if ! id kasm >/dev/null 2>&1; then
  useradd --create-home --uid 1001 --shell /bin/bash kasm
fi
mkdir -p /home/kasm/.vnc /home/kasm/.config/xfce4 /home/kasm/Desktop
cp -f "$ROOT_DIR/xfce/kasmvnc.yaml" /home/kasm/.vnc/kasmvnc.yaml
cp -f "$ROOT_DIR/xfce/xstartup" /home/kasm/.vnc/xstartup
cp -f "$ROOT_DIR/xfce/helpers.rc" /home/kasm/.config/xfce4/helpers.rc
chmod 755 /home/kasm/.vnc/xstartup
touch /home/kasm/.vnc/.de-was-selected
# Shortcut browser di Desktop bila file .desktop-nya ada (Chrome diinstall
# pada langkah 4, jadi ini dicoba lagi di akhir script).
chown -R kasm:kasm /home/kasm

# --- 3. KasmVNC .deb resmi (versi + SHA-256 dipatok per distro) ---
# Container aplikasi ini Ubuntu Jammy; varian debian_bookworm tetap
# didukung di sini bila base image-nya diganti balik ke Debian.
. /etc/os-release
case "${ID}:${VERSION_CODENAME}:${ARCH}" in
  debian:bookworm:amd64) kasm_asset=debian_bookworm; kasm_sha256=5f4bfda43e89178782eac37ae463b1d95d16ac5e45da8b7989ec75404e764993 ;;
  debian:bookworm:arm64) kasm_asset=debian_bookworm; kasm_sha256=b847429cbcf95736fdd5c3be682eea38cae4d689f012eec9c2d5f221b175d1c2 ;;
  ubuntu:jammy:amd64)    kasm_asset=ubuntu_jammy;    kasm_sha256=a7fb93f4ce3cfc93a3ddd593c23a437d8929791a79e1598ff2901cc7020b3e8f ;;
  ubuntu:jammy:arm64)    kasm_asset=ubuntu_jammy;    kasm_sha256=c537cc8be5bb316fdb9144c8296cdc1e111ca735064e66bb208d986dd61e64f6 ;;
  *)
    echo "[install-desktop] kombinasi distro/arsitektur ${ID}:${VERSION_CODENAME}:${ARCH} tidak didukung KasmVNC .deb" >&2
    exit 1
    ;;
esac
log "unduh KasmVNC v$KASMVNC_VERSION ($kasm_asset/$ARCH) dan verifikasi SHA-256"
curl -fsSL --retry 3 --output /tmp/kasmvnc.deb \
  "https://github.com/kasmtech/KasmVNC/releases/download/v${KASMVNC_VERSION}/kasmvncserver_${kasm_asset}_${KASMVNC_VERSION}_${ARCH}.deb"
printf '%s  %s\n' "$kasm_sha256" /tmp/kasmvnc.deb | sha256sum --check --status
apt-get install -y --no-install-recommends /tmp/kasmvnc.deb
rm -f /tmp/kasmvnc.deb

# --- 4. Chrome (amd64: .deb resmi Google; arm64: chromium Debian) ---
if [ "$ARCH" = "amd64" ]; then
  log "unduh google-chrome-stable (.deb resmi Google)"
  curl -fsSL --retry 3 --output /tmp/google-chrome.deb \
    "https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb"
  apt-get install -y --no-install-recommends /tmp/google-chrome.deb
  rm -f /tmp/google-chrome.deb
else
  if [ "${ID:-}" = "ubuntu" ]; then
    # Di Ubuntu paket chromium adalah transisi ke snap — tidak bisa jalan
    # di container. Browser desktop di arm64 memakai Chromium dari
    # Playwright (langkah 5), jadi distro chromium sengaja dilewati.
    log "chromium distro dilewati di Ubuntu $ARCH (snap); browser desktop memakai Chromium Playwright"
  else
    log "chrome untuk $ARCH tidak tersedia dari Google; install chromium Debian"
    apt-get install -y --no-install-recommends chromium
  fi
fi
cp -f /usr/share/applications/google-chrome.desktop /home/kasm/Desktop/ 2>/dev/null || true
cp -f /usr/share/applications/chromium.desktop /home/kasm/Desktop/ 2>/dev/null || true
chown -R kasm:kasm /home/kasm

# --- 5. Playwright + browser Chromium ---
log "npm: playwright@$PLAYWRIGHT_VERSION -> $NPM_PREFIX_DIR"
mkdir -p "$NPM_PREFIX_DIR" "$PLAYWRIGHT_BROWSERS_PATH"
npm install --prefix "$NPM_PREFIX_DIR" --omit=dev "playwright@$PLAYWRIGHT_VERSION"
log "playwright: unduh browser chromium ke $PLAYWRIGHT_BROWSERS_PATH (+deps apt)"
"$NPM_PREFIX_DIR/node_modules/.bin/playwright" install --with-deps chromium
# Browser cache harus bisa dibaca user desktop "kasm".
chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH"

# Bersihkan cache apt: filesystem runtime itu in-memory di Cloud Run.
rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb

touch "$MARKER"
log "selesai: XFCE + KasmVNC + Chrome + Playwright terpasang di instance ini"
