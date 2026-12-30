#!/bin/sh
# Dipanggil server.ts (spawn sebagai user "kasm") bila desktop terinstall.
# Password KasmVNC TIDAK dibuat di sini: gateway yang membuatnya lebih dulu
# lewat ensureDesktopPassword() dengan password yang SAMA PERSIS dengan
# OPENCODE_PASSWORD (melalui stdin kasmvncpasswd, tidak lewat env/file
# plaintext). Script ini hanya menyalakan server dengan sesi XFCE dari
# ~/.vnc/xstartup. -fg agar proses ini menjadi proses utama child gateway.
set -eu

export HOME=/home/kasm
export USER=kasm
export LOGNAME=kasm
export DISPLAY=:1

mkdir -p "$HOME/.vnc"

if [ ! -s "$HOME/.kasmpasswd" ]; then
  echo "xfce-start: $HOME/.kasmpasswd belum dibuat (gateway harus menjalankan ensureDesktopPassword dulu)" >&2
  exit 1
fi

exec kasmvncserver :1 -fg -autokill
