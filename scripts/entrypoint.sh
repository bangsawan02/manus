#!/bin/sh
# Entrypoint image: self-install sekali per instance, lalu gateway jadi PID 1.
# Urutan ini disengaja:
# 1. selfinstall.sh dipanggil SEBELUM node jalan, supaya package hasil
#    install langsung terlihat oleh proses gateway dan child process-nya.
# 2. Kegagalan selfinstall hanya menjadi peringatan di log — gateway tetap
#    start (lebih baik menyala tanpa tool tambahan daripada revisi gagal).
# 3. `exec` menggantikan shell ini, jadi node menjadi PID 1 dan menerima
#    SIGTERM langsung (handler shutdown di server.ts tetap berlaku).
set -e

cd /app

if [ "${SELFINSTALL_SKIP:-}" != "1" ]; then
  sh scripts/selfinstall.sh || echo "[entrypoint] PERINGATAN: selfinstall gagal; lanjut menjalankan gateway" >&2
fi

SELF_BIN="/workspace/selfinstall/node_modules/.bin"
case ":${PATH}:" in
  *":${SELF_BIN}:"*) ;;
  *) export PATH="${SELF_BIN}:${PATH}" ;;
esac

exec node dist/server.js
