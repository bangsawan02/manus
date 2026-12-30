# Arsitektur dan keputusan desain

## Arah produk
Hosting aplikasi OpenCode v2.5.1 dibungkus gateway TypeScript tipis yang bisa
dikembangkan sendiri. Prioritas: versi terkunci, autentikasi, rute custom yang
jelas batasnya terhadap upstream, DB persisten di workspace, dan keamanan
default yang aman.

## Gateway (server.ts)
Node.js (hasil compile TypeScript) menerima trafik pada `PORT` (default 3000).
Urutan penanganan:

1. **Rute dinamis runtime** (`dynamicRoutes`) — ditambahkan lewat
   `POST /api/routes` (Basic Auth), tanpa batas jumlah, tanpa rebuild/restart,
   persisten di `data/dynamic-routes.json`. Aksinya deklaratif: `json`,
   `text`, `redirect`, `proxy` (dengan placeholder `{{params.x}}`/`{{query.x}}`).
   Pattern manajemen `/api/routes/*` dicadangkan.
2. **Rute custom kode** (`routes` di `server.ts`) — dicocokkan per method + pattern
   (`:param` per segmen, `/*` di akhir). Menang atas upstream.
3. **Proxy** (`http-proxy`, HTTP + WebSocket) ke OpenCode internal di
   `127.0.0.1:OPENCODE_PORT` (default 4096).

Rute bawaan: `/readyz` (readiness via cek internal `/api/info` memakai
kredensial server), `/healthz`, `/api/gateway/info`, `/api/routes`,
`/api/db/status`, `POST /api/echo` (contoh pola POST), plus integrasi Xray
sebagai proses samping.

### Xray VLESS di `/xray` (untuk NekoBox)

Bila `XRAY_ENABLED=true` dan binary `xray` ada, gateway menulis
`data/xray/config.json` (0600) dan men-spawn Xray dengan satu inbound VLESS:
listen `127.0.0.1:XRAY_PORT` (default 10000), transport WebSocket `ws`,
`wsSettings.path = /xray`, `decryption: none`, outbound `freedom`.
Upgrade WebSocket publik ke `/xray` diteruskan gateway apa adanya (path
tidak diubah) ke Xray. UUID berasal dari `XRAY_UUID` bila diset dan valid,
selainnya digenerate dan disimpan `0600` di `data/xray/uuid`.
Share-link/subscription untuk NekoBox hanya dikeluarkan oleh
`GET /api/xray/share` yang mewajibkan Basic Auth yang sama dengan OpenCode
(`PUBLIC_HOST`/`XRAY_PUBLIC_PORT`/`XRAY_PUBLIC_TLS` menentukan isinya).
`GET /xray` menampilkan URI VLESS sebagai teks dan memakai Basic Auth
`XRAY_PAGE_PASSWORD` (fallback ke password OpenCode bila kosong).
WebSocket upgrade pada `/xray` tetap diteruskan ke Xray; rute HTTP itu sendiri
tidak membuka koneksi proxy. Catatan upstream: Xray
v26.x memberi warning transpor WebSocket deprecated (disarankan XHTTP),
tetapi VLESS-WS di versi terpaut ini tetap berfungsi dan terverifikasi.

OpenCode berjalan sebagai pengguna non-root dengan
`serve --hostname 127.0.0.1 --port <OPENCODE_PORT>` dan secret runtime
`OPENCODE_PASSWORD`. Gateway tidak pernah mencatat kredensial.

## Persistensi DB di workspace
OpenCode menyimpan DB SQLite-nya di `$XDG_DATA_HOME/opencode/opencode.db`.
Gateway mengarahkan `XDG_DATA_HOME` ke `OPENCODE_DATA_HOME` (default
`<project>/data`, di Docker `/workspace/data` pada volume) dan
`XDG_CONFIG_HOME` ke `<data>/config`. Dengan begitu DB ikut workspace dan
bertahan selama volume/folder workspace dipertahankan, tanpa perlu plugin.

Snapshot awal dibuat dengan `VACUUM INTO` (read-only di sumber) melalui
`scripts/copy-opencode-db.mjs`: sumber memakai WAL, jadi menyalin file `.db`
saja bisa ketinggalan transaksi yang masih di `-wal`. Hasil snapshot adalah
satu file utuh yang ter-checkpoint. Folder `data/` di-exclude dari git dan
dari build context Docker karena berisi riwayat sesi.

## Proot dan non-root runtime
Image production memasang Proot `5.1.0-1.3`. Gateway berjalan sebagai user
`node`; Xray dijalankan melalui `proot -r / -0` untuk mempertahankan pola
rootless tanpa rootfs Debian terpisah. `-0` hanya memetakan identitas root di
userland Proot dan tidak memberi hak root host/container. KasmVNC, XFCE, dan
Firefox tidak disertakan.

## Build
Docker multi-stage: stage build menjalankan `npm ci` + `tsc`, stage runtime
hanya `npm ci --omit=dev` + hasil `dist/`. Entrypoint runtime adalah
`node dist/server.js`. Untuk jalan tanpa Docker: `npm ci && npm run build &&
npm start` dengan environment yang sama.

## Deployment dan persistensi
Kontrak publikasi adalah container (`EXPOSE 3000`, healthPath `/readyz`).
Yang persisten hanyalah apa yang di-mount ke `/workspace` (termasuk
`/workspace/data`). Tanpa volume, filesystem kontainer — termasuk DB di
`/app/data` — hilang saat restart/redeploy. Visibilitas default `public`
dengan Basic Auth; perubahan rute memerlukan rebuild/redeploy image.

## Verifikasi yang dilakukan
Sintaks TypeScript tercompile bersih (`tsc --noEmit` + build), `sh -n` untuk
`xray-proot.sh`, SHA-256 Xray dicocokkan dengan digest resmi GitHub
Releases, dan gateway diuji lokal di port alternatif: rute custom, proksi
upstream terauntentikasi, share-link Xray (401 tanpa auth, link dengan auth),
serta handshake WebSocket ke Xray melalui gateway (config lolos
`xray run -test`). Build Docker diuji terpisah di host dengan Docker.
