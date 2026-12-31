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

# Pengaturan homepage (data/settings.json) menang atas env publish untuk
# self-install boot ini. File tidak ada = perilaku env lama persis.
SETTINGS_FILE="${OPENCODE_DATA_HOME:-/app/data}/settings.json"
if [ -f "$SETTINGS_FILE" ]; then
  eval "$(SETTINGS_FILE="$SETTINGS_FILE" node -e 'const fs=require("fs");try{const s=JSON.parse(fs.readFileSync(process.env.SETTINGS_FILE,"utf8"));const put=(k,v)=>{if(v!==undefined&&v!=="")console.log("export "+k+"="+JSON.stringify(String(v)))};put("SELFINSTALL_APT",s.selfinstallApt);put("SELFINSTALL_NPM",s.selfinstallNpm);put("SELFINSTALL_DESKTOP",s.desktopMode);put("SELFINSTALL_CDP",s.cdpMode);if(s.selfinstallSkip===true)console.log("export SELFINSTALL_SKIP=\"1\"");else if(s.selfinstallSkip===false)console.log("export SELFINSTALL_SKIP=\"\"");}catch(e){}')"
fi

if [ "${SELFINSTALL_SKIP:-}" != "1" ]; then
  sh scripts/selfinstall.sh || echo "[entrypoint] PERINGATAN: selfinstall gagal; lanjut menjalankan gateway" >&2
fi

SELF_BIN="/workspace/selfinstall/node_modules/.bin"
case ":${PATH}:" in
  *":${SELF_BIN}:"*) ;;
  *) export PATH="${SELF_BIN}:${PATH}" ;;
esac

exec node dist/server.js
