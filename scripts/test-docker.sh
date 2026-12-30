#!/usr/bin/env bash
# Test Dockerfile di dalam GitHub Codespace (Docker-in-Docker):
#   bash scripts/test-docker.sh
# Berisi: build image -> jalankan container -> smoke test semua rute.
set -euo pipefail

cd "$(dirname "$0")/.."

# Di Codespace kadang docker perlu sudo untuk panggilan pertama.
D() {
  if docker info >/dev/null 2>&1; then
    docker "$@"
  else
    sudo -n docker "$@"
  fi
}

echo "=== [1/4] Docker build (ini yang lama: XFCE + Firefox ESR via proot) ==="
date
D build -t opencweb:test .
echo "=== Build selesai: $(date) ==="
D images opencweb:test --format '{{.Repository}}:{{.Tag}} {{.Size}}'

echo "=== [2/4] Jalankan container ==="
D rm -f opencweb-test >/dev/null 2>&1 || true
D run -d --name opencweb-test \
  -e NODE_ENV=production \
  -e OPENCODE_PASSWORD=codespace-smoke-password \
  -e PUBLIC_HOST=localhost \
  -p 3000:3000 \
  -v "$PWD:/workspace" \
  opencweb:test

echo "=== [3/4] Smoke test ==="
for i in $(seq 1 60); do
  if curl -fs http://127.0.0.1:3000/readyz >/dev/null 2>&1; then
    echo "gateway ready (setelah ~$((i * 2)) detik)"
    break
  fi
  if [ "$i" = "60" ]; then
    echo "GAGAL: gateway tidak ready. Log:"
    D logs opencweb-test
    exit 1
  fi
  sleep 2
done

echo "--- /healthz ---"
curl -fs http://127.0.0.1:3000/healthz; echo
echo "--- /api/xray/status ---"
curl -fs http://127.0.0.1:3000/api/xray/status; echo
echo "--- /api/xray/share (auth) ---"
curl -fs -u opencode:codespace-smoke-password http://127.0.0.1:3000/api/xray/share | head -c 400; echo
echo "--- /xfce/ (KasmVNC: 401 login / 200 = dua-duanya berarti upstream hidup) ---"
curl -s -o /dev/null -w 'HTTP %{http_code}\n' http://127.0.0.1:3000/xfce/

echo "=== [4/4] Log terakhir container ==="
D logs --tail 50 opencweb-test

cat <<'EOF'

SELESAI. Container test tetap jalan dengan nama opencweb-test.
Berhenti/bersihkan:  docker stop opencweb-test && docker rm opencweb-test
Buka UI di tab Ports Codespace (port 3000), desktop di <url-port-3000>/xfce
Jangan lupa stop/delete Codespace ini setelah selesai agar tidak boros menit.
EOF
