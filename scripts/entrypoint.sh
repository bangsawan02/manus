#!/bin/sh
# Entrypoint image: gateway langsung jadi PID 1, tanpa self-install saat boot.
# `exec` menggantikan shell ini supaya node menerima SIGTERM langsung
# (handler shutdown di server.ts tetap berlaku).
# Install yang tersisa bersifat malas dan terjadi SETELAH gateway siap
# (engine CDP di /cdp lewat scripts/install-cdp.sh).
set -e

cd /app
exec node dist/server.js
