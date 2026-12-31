#!/bin/sh
# Boot-time self-install (dijalankan entrypoint.sh di awal setiap instance).
#
# Kenapa di sini, bukan `postinstall` package.json?
# `postinstall` hanya jalan saat `npm ci`/`npm install`, yaitu saat image
# di-build (publish). Cold start instance berikutnya TIDAK menjalankan npm
# sama sekali — entrypoint langsung `node dist/server.js`. Script inilah
# hook runtime-nya: jalan tiap instance baru lahir, lalu
# `exec node dist/server.js` mengambil alih sebagai PID 1.
#
# Sifat:
# - Idempotent per instance: marker di /tmp berdasarkan hash daftar paket.
#   Instance mati -> marker hilang (FS ephemeral) -> cold start berikutnya
#   install lagi otomatis. Instance yang sama -> dilewati.
# - Non-fatal di pemanggil (entrypoint): gagal di sini tidak boleh
#   menggagalkan gateway nyala. Script ini sendiri memakai `set -e` agar
#   kegagalan terlihat di log dan marker TIDAK ditulis (dicoba lagi boot
#   berikutnya), tetapi entrypoint menangkapnya dengan `|| echo`.
# - Daftar paket bisa dioverride dari env tanpa rebuild:
#     SELFINSTALL_APT  (default "sudo procps git sqlite3")
#     SELFINSTALL_NPM  (default kosong; contoh "some-cli@1.2.3")
#     SELFINSTALL_SKIP=1 untuk melewati sepenuhnya.
# - Dependency utama aplikasi (@opencode/cli, http-proxy) TIDAK diinstall
#   di sini — sudah baked ke image saat docker build. Self-install hanya
#   untuk tool tambahan yang memang tidak ada di base image.
# - Xray dan OpenCode juga TIDAK diinstall di sini, dengan alasan yang
#   sama: keduanya baked ke image saat docker build (Xray-core terunduh
#   dan terverifikasi SHA-256 di Dockerfile, OpenCode via `npm ci`).
# - Satu-satunya pengecualian besar adalah stack desktop
#   (XFCE + KasmVNC + Chrome + Playwright) lewat install-desktop.sh:
#   mode SELFINSTALL_DESKTOP: "1" = install saat boot, "auto" (default)
#   = install malas saat /xfce pertama kali diakses, "0" = nonaktif.
# - Pengecualian kedua adalah engine CDP (Moli single-binary) lewat
#   install-cdp.sh: mode SELFINSTALL_CDP: "1" = install saat boot,
#   "auto" (default) = install malas saat /cdp pertama diakses,
#   "0" = CDP nonaktif. Marker-nya sendiri, di luar SIG dasar di bawah.
# - Ingat batas startup Cloud Run: container harus listen di $PORT dalam
#   4 menit setelah start. Jaga daftar paket tetap ramping.

set -eu

log() {
  printf '[selfinstall] %s %s\n' "$(date -u +%FT%TZ 2>/dev/null || printf 'boot')" "$*"
}

ROOT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)

APT_PACKAGES="${SELFINSTALL_APT:-sudo procps git sqlite3}"
NPM_PACKAGES="${SELFINSTALL_NPM:-}"
NPM_PREFIX_DIR="${SELFINSTALL_NPM_PREFIX:-/workspace/selfinstall}"

if [ "${SELFINSTALL_SKIP:-}" = "1" ]; then
  log "dilewati (SELFINSTALL_SKIP=1)"
  exit 0
fi

SIG=$(printf '%s|%s|%s|%s' "$APT_PACKAGES" "$NPM_PACKAGES" "$NPM_PREFIX_DIR" "${SELFINSTALL_DESKTOP:-auto}" | sha256sum | cut -c1-16)
MARKER="/tmp/.opencweb-selfinstalled-$SIG"
if [ -f "$MARKER" ]; then
  log "sudah terpasang di instance ini (marker $MARKER), dilewati"
  exit 0
fi

log "mulai: apt=[$APT_PACKAGES] npm=[$NPM_PACKAGES] prefix=[$NPM_PREFIX_DIR]"

if [ -n "$APT_PACKAGES" ]; then
  if [ "$(id -u)" != "0" ]; then
    log "PERINGATAN: bukan root, install apt dilewati"
  else
    apt-get update
    # Word-splitting APT_PACKAGES disengaja (daftar paket dipisah spasi).
    # shellcheck disable=SC2086
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $APT_PACKAGES
    # Filesystem runtime itu in-memory (Cloud Run): bersihkan cache apt
    # supaya tidak memakan jatah RAM instance.
    rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*.deb
  fi
fi

if [ -n "$NPM_PACKAGES" ]; then
  mkdir -p "$NPM_PREFIX_DIR"
  # Paket CLI hasil install ini tersedia di $NPM_PREFIX_DIR/node_modules/.bin
  # (entrypoint.sh menambahkan path itu ke PATH sebelum exec node).
  # shellcheck disable=SC2086
  npm install --prefix "$NPM_PREFIX_DIR" --omit=dev $NPM_PACKAGES
fi

# --- Desktop: XFCE + KasmVNC + Chrome + Playwright (rute /xfce) ---
# Xray/OpenCode tidak disentuh di sini (baked di image, lihat header).
case "${SELFINSTALL_DESKTOP:-auto}" in
  1)
    log "SELFINSTALL_DESKTOP=1: install desktop stack saat boot"
    sh "$ROOT_DIR/scripts/install-desktop.sh"
    ;;
  0)
    log "desktop nonaktif (SELFINSTALL_DESKTOP=0)"
    ;;
  *)
    log "desktop mode auto: install malas saat /xfce pertama kali diakses setelah autentikasi"
    ;;
esac

# --- CDP: engine Moli untuk rute /cdp (install malas, lihat install-cdp.sh) ---
case "${SELFINSTALL_CDP:-auto}" in
  1)
    log "SELFINSTALL_CDP=1: install engine CDP (moli) saat boot"
    sh "$ROOT_DIR/scripts/install-cdp.sh"
    ;;
  0)
    log "CDP nonaktif (SELFINSTALL_CDP=0)"
    ;;
  *)
    log "CDP mode auto: install malas saat /cdp pertama kali diakses"
    ;;
esac

touch "$MARKER"
log "selesai"
