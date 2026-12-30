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
(isinya ditentukan `PUBLIC_HOST`/`XRAY_PUBLIC_PORT`/`XRAY_PUBLIC_TLS` bila
diset, selain itu diturunkan dari header `Host`/`X-Forwarded-*` pada request
yang masuk — penting untuk publish Manus yang domainnya baru diketahui
setelah deploy).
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

## Non-root runtime
Gateway dan Xray sama-sama berjalan langsung sebagai user `node` non-root —
tidak ada lagi wrapper Proot maupun rootfs terpisah di image. Transport
Xray dapat dipilih lewat `XRAY_TRANSPORT` (`ws` default, atau `xhttp`):
config inbound, share-link, dan routing HTTP gateway di path `/xray`
mengikuti pilihan itu. Secara default routing Xray memblokir IP
privat/loopback/link-local ke outbound `blackhole`
(`XRAY_BLOCK_PRIVATE=true`; matikan hanya bila akses LAN disengaja).
KasmVNC, XFCE, dan Firefox tidak disertakan.

## Build
Docker multi-stage: stage build menjalankan `npm ci` + `tsc`, stage runtime
hanya `npm ci --omit=dev` + hasil `dist/`. Base image dipin dengan digest
(`mirror.gcr.io/library/node:22-bookworm-slim@sha256:...`) di kedua stage.
Setelah `npm ci` runtime, paket platform `@opencode/cli-*` yang tidak
terpakai (varian arsitektur/libc lain) dihapus — binary yang jalan sudah
disalin postinstall ke `cli/bin/` — lalu `opencode --version` dijalankan
sebagai bukti pengepasan itu aman. Entrypoint runtime adalah
`node dist/server.js`. Untuk jalan tanpa Docker: `npm ci && npm run build &&
npm start` dengan environment yang sama.

## Deployment dan persistensi
Kontrak publikasi adalah container (`EXPOSE 3000`, healthPath `/readyz`).
Yang persisten hanyalah apa yang di-mount ke `/workspace` (termasuk
`/workspace/data`). Tanpa volume, filesystem kontainer — termasuk DB di
`/app/data` — hilang saat restart/redeploy. Visibilitas default `public`
dengan Basic Auth; perubahan rute memerlukan rebuild/redeploy image.

## Verifikasi yang dilakukan
Sintaks TypeScript tercompile bersih (`tsc --noEmit` + build), SHA-256 Xray
dicocokkan dengan digest resmi GitHub Releases, dan gateway diuji lokal di
port alternatif: rute custom, proksi upstream terauntentikasi, share-link
Xray (401 tanpa auth, link dengan auth), handshake WebSocket ke Xray
melalui gateway, config transport `xhttp` dan routing block-private (keduanya
lolos `xray run -test` pada binary v26.12.22 asli), serta pengepasan paket
`@opencode/cli-*` dibuktikan dengan `opencode --version` tetap jalan.
Build Docker diuji terpisah di host dengan Docker.
