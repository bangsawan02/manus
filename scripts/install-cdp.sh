#!/bin/sh
# Self-install engine CDP (Moli single-binary) untuk rute /cdp.
#
# Ini padanan ensure-moli.sh di repo browser-run-cdp, dipangkas ke kebutuhan
# manus gateway: unduh binary moli dari GitHub releases lexmount/moli ke
# $BROWSER_CDP_HOME/bin (default <data>/cdp/bin), verifikasi bisa jalan,
# tulis marker per-instance di /tmp. Tanpa root, tanpa apt, tanpa bake ke
# image — sama seperti pola XFCE (install-desktop.sh), hanya jauh lebih
# ringan (satu binary ~belasan MB, bukan Chromium seutuhnya).
#
# Pemicu install (salah satu):
# - Boot instance, bila SELFINSTALL_CDP=1 (dipanggil entrypoint.sh).
# - Lazily saat rute /cdp pertama kali diakses (server.ts mem-spawn script
#   ini sekali; request saat provisioning dijawab 503 "belum siap").
#   Default untuk SELFINSTALL_CDP adalah "auto" = hanya jalur malas ini;
#   set "0" untuk menonaktifkan CDP sepenuhnya (gateway juga menolak).
#
# Env override:
# - BROWSER_CDP_HOME  direktori instalasi (default <project>/data/cdp;
#                     gateway mengoper nilai ini dari OPENCODE_DATA_HOME)
# - MOLI_VERSION      tag release, mis. v1.2.3 (default: latest)
# - MOLI_PATH         binary eksplisit (gateway memakainya bila terisi)
set -eu

log() {
  printf '[install-cdp] %s %s\n' "$(date -u +%FT%TZ 2>/dev/null || printf 'boot')" "$*"
}

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) asset="moli-x86_64-unknown-linux-gnu.tar.gz" ;;
  aarch64|arm64) asset="moli-aarch64-unknown-linux-gnu.tar.gz" ;;
  *) echo "[install-cdp] arsitektur tidak didukung: $ARCH" >&2; exit 1 ;;
esac

CDP_HOME="${BROWSER_CDP_HOME:-$ROOT_DIR/data/cdp}"
BIN_DIR="$CDP_HOME/bin"
BIN="$BIN_DIR/moli"
VERSION="${MOLI_VERSION:-latest}"

SIG=$(printf '%s|%s' "$ARCH" "$VERSION" | sha256sum | cut -c1-16)
MARKER="/tmp/.opencweb-cdp-installed-$SIG"

works() {
  [ -x "$1" ] && { "$1" --version >/dev/null 2>&1 || "$1" version >/dev/null 2>&1; }
}

if [ -f "$MARKER" ] && works "$BIN"; then
  log "sudah terpasang di instance ini (marker $MARKER), dilewati"
  exit 0
fi

mkdir -p "$BIN_DIR"

if works "$BIN"; then
  log "binary sudah ada: $BIN"
  touch "$MARKER"
  touch "$CDP_HOME/.installed"
  exit 0
fi

if [ -n "${MOLI_VERSION:-}" ]; then
  url="https://github.com/lexmount/moli/releases/download/$VERSION/$asset"
else
  url="https://github.com/lexmount/moli/releases/latest/download/$asset"
fi

tmpd=$(mktemp -d)
trap 'rm -rf "$tmpd"' EXIT INT TERM

log "unduh $asset ($VERSION) ..."
if curl -fsSL --retry 3 -o "$tmpd/pkg.tar.gz" "$url" && tar -xzf "$tmpd/pkg.tar.gz" -C "$tmpd"; then
  found=$(find "$tmpd" -maxdepth 3 -name moli -type f | head -1)
  if [ -n "$found" ]; then
    cp "$found" "$BIN" && chmod +x "$BIN"
    log "unduh langsung OK: $BIN"
  fi
fi

if ! works "$BIN"; then
  log "fallback installer resmi moli ..."
  curl --proto '=https' --tlsv1.2 -fsSL \
    https://github.com/lexmount/moli/releases/latest/download/moli-installer.sh | sh || true
  if [ -x "$HOME/.local/bin/moli" ]; then
    cp "$HOME/.local/bin/moli" "$BIN" && chmod +x "$BIN"
  fi
fi

if ! works "$BIN"; then
  log "FATAL: binary moli tidak bisa dijalankan di $BIN" >&2
  exit 1
fi

touch "$MARKER"
touch "$CDP_HOME/.installed"
log "selesai: $($BIN --version 2>/dev/null | head -1 || $BIN version 2>/dev/null | head -1) di $BIN"
