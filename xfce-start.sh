#!/bin/sh
# Script ini berjalan DI DALAM rootfs Debian proot (bukan di container utama).
# Dipanggil server.ts lewat proot sebagai user "kasm" (1000:1000).
set -eu

export HOME=/home/kasm
export USER=kasm
export LOGNAME=kasm
export DISPLAY=:1

mkdir -p "$HOME/.vnc"

# Password login KasmVNC (user: kasm).
# Urutan sumber: env XFCE_PASSWORD, lalu file /opencweb-data/xfce-password.txt
# yang dibuat server.ts di folder data workspace (bind-mounted ke /opencweb-data).
pass="${XFCE_PASSWORD:-}"
if [ -z "$pass" ] && [ -r /opencweb-data/xfce-password.txt ]; then
  pass=$(head -n 1 /opencweb-data/xfce-password.txt)
fi
if [ -z "$pass" ]; then
  echo "xfce-start: XFCE_PASSWORD kosong dan /opencweb-data/xfce-password.txt tidak terbaca" >&2
  exit 1
fi

# Buat file password KasmVNC sekali saja (pertama jalan).
if [ ! -s "$HOME/.kasmpasswd" ]; then
  printf '%s\n%s\n' "$pass" "$pass" | kasmvncpasswd -u kasm -w >/dev/null
fi

# Konfigurasi ada di ~/.vnc/kasmvnc.yaml dan sesi XFCE di ~/.vnc/xstartup
# (disiapkan Dockerfile). -fg agar proses ini menjadi proses utama proot.
exec kasmvncserver :1 -fg -autokill
