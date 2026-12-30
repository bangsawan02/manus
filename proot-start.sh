#!/bin/sh
set -eu

ROOTFS="${FREEROOT_ROOTFS:-/opt/freeroot/rootfs}"
SHARED_WORKSPACE="${FREEROOT_SHARED_WORKSPACE:-/workspace}"

if ! command -v proot >/dev/null 2>&1; then
  echo "proot is not installed in this container." >&2
  exit 127
fi
if [ ! -x "$ROOTFS/usr/bin/bash" ] || [ ! -x "$ROOTFS/usr/bin/env" ]; then
  echo "Debian Proot rootfs is missing or incomplete at: $ROOTFS" >&2
  exit 1
fi
if [ ! -d "$SHARED_WORKSPACE" ]; then
  echo "Shared OpenCode workspace is missing: $SHARED_WORKSPACE" >&2
  exit 1
fi

# -0 emulates root inside the user-space Debian filesystem only; it does not grant host root.
exec proot \
  --rootfs="$ROOTFS" \
  -0 \
  -w /root \
  -b /dev \
  -b /proc \
  -b /sys \
  -b /etc/resolv.conf \
  -b "$SHARED_WORKSPACE:/workspace" \
  /usr/bin/env HOME=/root USER=root LOGNAME=root TERM="${TERM:-xterm}" /usr/bin/bash -l
