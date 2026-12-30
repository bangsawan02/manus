#!/usr/bin/env bash
# Dijalankan sekali saat Codespace dibuat (devcontainer).
set -u

echo "== Menunggu Docker daemon di Codespace =="
for i in $(seq 1 30); do
  if docker info >/dev/null 2>&1 || sudo -n docker info >/dev/null 2>&1; then
    echo "Docker daemon siap."
    break
  fi
  if [ "$i" = "30" ]; then
    echo "PERINGATAN: Docker daemon belum menjawab setelah 60 detik."
    echo "Coba di terminal Codespace: sudo dockerd (atau buka ulang Codespace)."
  fi
  sleep 2
done

docker --version 2>/dev/null || sudo -n docker --version 2>/dev/null || true
df -h / /workspaces 2>/dev/null | head -n 5 || true
echo "Test Dockerfile kapan saja dengan:  bash scripts/test-docker.sh"
