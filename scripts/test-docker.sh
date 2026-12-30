#!/usr/bin/env bash
# Test Dockerfile di dalam GitHub Codespace (Docker-in-Docker):
#   bash scripts/test-docker.sh
# Berisi: build image -> jalankan container -> smoke test gateway, Xray,
# dan status desktop /xfce (tanpa memicu install desktop yang berat).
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

echo "=== [1/4] Docker build (gateway + Xray) ==="
date
D build -t opencweb:test .
echo "=== Build selesai: $(date) ==="
D images opencweb:test --format '{{.Repository}}:{{.Tag}} {{.Size}}'

echo "=== [2/4] Jalankan container ==="
D rm -f opencweb-test >/dev/null 2>&1 || true
D run -d --name opencweb-test \
  -e NODE_ENV=production \
  -e OPENCODE_PASSWORD=codespace-smoke-password \
  -e XRAY_PAGE_PASSWORD=codespace-xray-password \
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
xray_status=$(curl -fs http://127.0.0.1:3000/api/xray/status)
echo "$xray_status"
if [[ "$xray_status" != *'"running":true'* ]]; then
  echo "GAGAL: Xray tidak berjalan. Log:"
  D logs opencweb-test
  exit 1
fi
echo "--- /xray URL auth ---"
unauth_status=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/xray)
if [ "$unauth_status" != "401" ]; then
  echo "GAGAL: /xray seharusnya meminta Basic Auth (HTTP 401), mendapat $unauth_status"
  exit 1
fi
xray_url=$(curl -fs -u opencode:codespace-xray-password http://127.0.0.1:3000/xray)
if [[ "$xray_url" != vless://* ]]; then
  echo "GAGAL: /xray tidak mengembalikan URL VLESS"
  exit 1
fi
echo "URL VLESS ditampilkan setelah autentikasi."
curl -fs -o /dev/null -u opencode:codespace-smoke-password http://127.0.0.1:3000/api/xray/share
echo "--- /api/xfce/status + /xfce tanpa auth ---"
xfce_status=$(curl -fs http://127.0.0.1:3000/api/xfce/status)
echo "$xfce_status"
if [[ "$xfce_status" != *'"path":"/xfce"'* ]]; then
  echo "GAGAL: /api/xfce/status tidak mengembalikan path /xfce"
  exit 1
fi
# Tanpa auth harus 401 DAN tidak boleh memicu install desktop.
xfce_unauth_status=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3000/xfce)
if [ "$xfce_unauth_status" != "401" ]; then
  echo "GAGAL: /xfce seharusnya meminta Basic Auth (HTTP 401), mendapat $xfce_unauth_status"
  exit 1
fi
echo "=== [4/4] Log terakhir container ==="
D logs --tail 50 opencweb-test

cat <<'EOF'

SELESAI. Container test tetap jalan dengan nama opencweb-test.
Berhenti/bersihkan:  docker stop opencweb-test && docker rm opencweb-test
Gateway UI tersedia di tab Ports Codespace (port 3000).
Jangan lupa stop/delete Codespace ini setelah selesai agar tidak boros menit.
EOF
