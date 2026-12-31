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

Rute bawaan: `/` (halaman status self-install, bukan OpenCode),
`/oc/*` (proxy strip-prefix ke OpenCode), `/cdp/*` (halaman status + WS CDP via engine Moli self-install), `/readyz` (readiness via cek internal `/api/info` memakai
kredensial server), `/healthz`, `/api/gateway/info`, `/api/routes`,
`/api/selfinstall/status`, `/api/proxy/status` + `POST /api/proxy/config` (toggle proxy keluar OpenCode via VLESS eksternal), `/api/nvidia/status` + `POST /api/nvidia/config` (token NVIDIA NIM dari homepage), backup/restore DB OpenCode ke GitHub via `GH_TOKEN` (`POST /api/db/backup|restore`), `/api/db/status`, `POST /api/echo` (contoh pola POST), plus login gate cookie (POST `/login`) untuk homepage, dan integrasi Xray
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

OpenCode berjalan sebagai proses root di dalam container namespace dengan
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

## Root runtime dan boot-time self-install
Gateway, OpenCode, dan Xray sama-sama berjalan sebagai root di dalam
container (`USER root` di Dockerfile) — disengaja, bukan kelalaian:
entrypoint membutuhkan root untuk `apt-get` saat boot, dan gateway
men-spawn kedua child process secara langsung tanpa wrapper Proot
maupun rootfs terpisah. Konsekuensinya, pemegang `OPENCODE_PASSWORD`
pada praktiknya punya akses root di dalam container; password yang
kuat dan acak adalah kontrol utamanya.
Transport Xray dapat dipilih lewat `XRAY_TRANSPORT` (`ws` default, atau
`xhttp`): config inbound, share-link, dan routing HTTP gateway di path
`/xray` mengikuti pilihan itu. Secara default routing Xray memblokir IP
privat/loopback/link-local ke outbound `blackhole`
(`XRAY_BLOCK_PRIVATE=true`; matikan hanya bila akses LAN disengaja).
Proses Xray yang keluar/crash di-respawn gateway dengan backoff
(2 detik, digandakan sampai maks 30 detik, direset setelah bertahan
>60 detik); saat shutdown yang disengaja respawn dimatikan.
Desktop XFCE/KasmVNC tersedia sebagai **install runtime** di rute
`/xfce` (`scripts/install-desktop.sh`, config di `xfce/`): mode
`SELFINSTALL_DESKTOP=auto` (default) memasang stack secara malas saat
akses pertama yang terautentikasi, mode `1` saat boot, mode `0` mati.
Password KasmVNC user `kasm` disamakan persis dengan
`OPENCODE_PASSWORD` dan dibuat gateway lewat stdin `kasmvncpasswd`
tiap start (tanpa env/file plaintext baru). Xray/OpenCode tidak masuk
pola ini — keduanya tetap baked saat build. Stack desktop berukuran
orde GB dan sesi XFCE+Chrome itu berat: di instance 512 MB ala Manus
hampir pasti tidak muat, dan kegagalan install sengaja tidak mematikan
gateway (log + HTTP 503 di `/xfce`). Firefox tidak disertakan; browser
desktopnya Chrome (amd64) / Chromium (arm64).

Entrypoint runtime adalah `sh scripts/entrypoint.sh`: script itu
menjalankan `scripts/selfinstall.sh` sekali di awal setiap instance
lalu `exec node dist/server.js`. Self-install bersifat idempotent per
instance (marker `/tmp/.opencweb-selfinstalled-<hash>`), daftarnya
diatur env `SELFINSTALL_APT`/`SELFINSTALL_NPM`, dan kegagalannya tidak
menggagalkan startup gateway. Script hanya di-COPY ke image pada layer
terakhir Dockerfile — tidak dijalankan saat build — sehingga waktu
publish praktis tidak bertambah; biayanya muncul di cold start pertama
dan wajib muat di dalam batas startup platform (Cloud Run mengharuskan
app listen di `$PORT` dalam 4 menit). Dependency utama aplikasi tidak
pernah diinstall di sini: `npm ci` di Dockerfile-lah yang memasangnya
ke image saat build.

## Build
Docker multi-stage dengan **satu kali `npm ci`**: stage build menjalankan
`npm ci --include=dev` + `tsc`, lalu `npm prune --omit=dev` membuang
devDependencies dan paket platform `@opencode/cli-*` yang tidak terpakai
(varian arsitektur/libc lain; binary yang jalan sudah disalin postinstall
ke `cli/bin/`) — lalu `opencode --version` dijalankan sebagai bukti
pengepasan itu aman. Stage runtime hanya menyalin `node_modules` hasil
pangkasan + `dist/` dari stage build: **tidak ada `npm ci` di runtime
stage, dan tidak ada `npm ci` saat cold start** — dependencies utama
termasuk OpenCode baked ke image, sedangkan self-install runtime hanya
untuk tool tambahan/desktop. Base image adalah Ubuntu 22.04 (Jammy)
terpin digest (`mirror.gcr.io/library/ubuntu:22.04@sha256:...`) pada
stage bersama `nodebase`, dengan Node.js 22 dari tarball resmi
nodejs.org (versi + SHA-256 per arsitektur dipatok di Dockerfile;
tag `node:*_jammy` sudah tidak diterbitkan Docker Hub untuk Node 22).
Entrypoint runtime adalah
`sh scripts/entrypoint.sh` (disalin di layer terakhir runtime stage)
yang menjalankan self-install per instance lalu
`exec node dist/server.js`. Untuk jalan tanpa Docker: `npm ci && npm run build &&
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
Perubahan self-install/respawn diverifikasi dengan `sh -n` kedua script,
uji jalan `scripts/selfinstall.sh` di sandbox container (run pertama
memasang `sudo`/`procps`/`git` dalam hitungan detik, run kedua no-op via
marker, dan `sudo`/`ps`/`free`/`uptime`/`git` terverifikasi ada), serta
`tsc --noEmit` dan `npm run build` yang bersih. Perubahan desktop
diverifikasi sebatas `sh -n` semua script baru, `tsc` bersih, ketersediaan
paket apt yang dipakai, dan smoke check di `scripts/test-docker.sh`
(`/api/xfce/status` + HTTP 401 di `/xfce` tanpa auth, tanpa memicu
install); E2E sesi XFCE membutuhkan host Docker asli (Codespace/VPS)
dan belum dijalankan di sandbox agent.
Build Docker diuji terpisah di host dengan Docker.
