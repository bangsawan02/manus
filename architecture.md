# Arsitektur dan keputusan desain

## Arah produk
Hosting aplikasi OpenCode v2.5.1 dibungkus gateway TypeScript tipis yang bisa
dikembangkan sendiri. Prioritas: versi terkunci, autentikasi, rute custom yang
jelas batasnya terhadap upstream, DB persisten di workspace, dan keamanan
default yang aman.

## Gateway (server.ts)
Node.js (hasil compile TypeScript) menerima trafik pada `PORT` (default 3000).
Urutan penanganan:

1. **Rute custom** (`routes` di `server.ts`) — dicocokkan per method + pattern
   (`:param` per segmen, `/*` di akhir). Menang atas upstream.
2. **Proxy** (`http-proxy`, HTTP + WebSocket) ke OpenCode internal di
   `127.0.0.1:OPENCODE_PORT` (default 4096).

Rute bawaan: `/readyz` (readiness via cek internal `/api/info` memakai
kredensial server), `/healthz`, `/api/gateway/info`, `/api/routes`,
`/api/db/status`, `POST /api/echo` (contoh pola POST), plus dua integrasi
proses samping di bawah ini.

### Desktop XFCE di `/xfce` (KasmVNC dalam proot Debian)

Bila `XFCE_ENABLED=true`, gateway men-spawn KasmVNC **di dalam rootfs Debian
proot** (`xfce-start.sh`, user `kasm` 1000:1000 via `--change-id`), mendengarkan
hanya di loopback (`127.0.0.1:KASMVNC_PORT`, default 6901, HTTP). Request
`/xfce/*` di-strip prefix-nya lalu diproxy ke sana — aset web KasmVNC
relatif (`./assets/...`) jadi bekerja di subpath. Satu pengecualian: UI
KasmVNC selalu membuka WebSocket ke `/websockify` di root origin, jadi
upgrade ke path persis itu juga dirutekan ke KasmVNC oleh gateway. Login
desktop memakai akun KasmVNC `kasm`; passwordnya dari `XFCE_PASSWORD` atau
digenerate sekali dan disimpan `0600` di `data/xfce-password.txt`.
Rootfs proot bukan Ubuntu: Dockerfile membuatnya dengan `debootstrap`
Debian Bookworm, lalu menginstall `xfce4`, `firefox-esr`, dan `.deb`
KasmVNC Bookworm (SHA-256 terpaut) **ke dalam rootfs itu lewat proot**.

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
(`PUBLIC_HOST`/`XRAY_PUBLIC_PORT`/`XRAY_PUBLIC_TLS` menentukan isinya) —
rute info biasa tidak pernah mengekspos UUID. Catatan upstream: Xray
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

## Proot (Debian) dan desktop
Image production memasang Proot `5.1.0-1.3` dari paket Debian Bookworm dan
membuat rootfs **Debian 12 Bookworm** di `/opt/freeroot/rootfs` via
`debootstrap`. Ke dalam rootfs itulah Dockerfile menginstall (lewat proot)
`xfce4` + `firefox-esr` dari repo Debian resmi dan paket `.deb` KasmVNC
Bookworm dengan SHA-256 terpaut per arsitektur, plus user desktop `kasm`
dan konfigurasi di `xfce/` + `xfce-start.sh`. `proot-start` menjalankan
shell Debian rootfs saat dipanggil manual. Di environment tertentu (mis.
kernel gVisor) proot/ptrace bisa bermasalah dan platform menyediakan
alternatif `root-start` berbasis `unshare+chroot` di luar project ini —
gateway hanya bergantung pada rootfs proot untuk fitur `/xfce`.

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
`proot-start.sh` dan `xfce-start.sh`, SHA-256 aset KasmVNC/Xray dicocokkan
dengan digest resmi GitHub Releases, dan gateway diuji lokal di port
alternatif (di luar instance yang sedang berjalan): rute custom, proksi
upstream terauntentikasi, strip-prefix `/xfce/` ke stub KasmVNC, upgrade
WebSocket `/websockify` dan `/xfce/websockify`, share-link Xray (401 tanpa
auth, link dengan auth), serta handshake WebSocket **ke Xray asli v26.12.22**
lewat gateway (config lolos `xray run -test`). Build Docker itu sendiri —
termasuk install XFCE/KasmVNC/Firefox-ESR di dalam proot — hanya bisa
diverifikasi penuh di host/platform dengan Docker.
