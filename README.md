# opencweb-gateway — OpenCode Web + Gateway TypeScript

Menjalankan **UI Web resmi OpenCode v2.5.1** di balik gateway `server.ts` (TypeScript).
Gateway meneruskan semua trafik ke OpenCode internal, tapi rute custom yang kamu
tulis di `server.ts` dicocokkan lebih dulu — jadi setelah publish, rute baru bisa
ditambah bebas tanpa menyentuh upstream OpenCode.

DB OpenCode **disimpan di workspace project ini** (`data/opencode/opencode.db`)
dan ikut persisten selama folder workspace dipertahankan.

## Struktur

```
opencweb/
├── server.ts               ← GATEWAY: spawn OpenCode + proxy + rute custom
│                               (+ Xray VLESS di /xray)
├── scripts/copy-opencode-db.mjs  ← refresh snapshot DB dari OpenCode yang jalan
├── scripts/entrypoint.sh         ← wrapper boot: self-install lalu exec node
├── scripts/selfinstall.sh        ← install apt/npm tambahan tiap cold start
├── scripts/install-desktop.sh    ← install XFCE/KasmVNC/Chrome/Playwright (runtime)
├── scripts/xfce-start.sh         ← starter sesi KasmVNC user kasm
├── xfce/                         ← config KasmVNC + xstartup XFCE untuk install-desktop
├── Dockerfile              ← build production (multi-stage, dist/server.js);
│                             base image dipin digest, menyertakan Xray-core (tanpa GUI)
├── package.json / package-lock.json
├── tsconfig.json
├── requirements.md
├── architecture.md
└── data/                   ← TIDAK masuk git/image (lihat .gitignore/.dockerignore)
    ├── opencode/opencode.db   ← DB OpenCode (sesi, pesan, katalog model)
    ├── config/opencode/       ← konfigurasi OpenCode
    └── xray/                  ← uuid + config.json Xray (0600)
```

Arsitektur runtime:

```
Browser ──► server.ts gateway (:3000)
              │ /                  → halaman status self-install
              │ /oc/*              → proxy strip prefix ke OpenCode
              │ /cdp/*             → CDP (Moli per-sesi, self-install)
              │ rute custom cocok? → handler di server.ts
              │ WS /xray           → Xray VLESS (127.0.0.1:10000)
              │ tidak cocok        → proxy HTTP+WebSocket
              ▼
            opencode serve (127.0.0.1:4096)
              ├─ workspace : $OPENCODE_WORKSPACE (default /workspace)
              └─ DB        : $OPENCODE_DATA_HOME/opencode/opencode.db
```

## Menjalankan tanpa Docker (lokal)

Butuh Node.js ≥ 22.5.

```bash
npm ci --include=dev    # install dependency (@opencode/cli 2.5.1, http-proxy, TS)
                        # --include=dev perlu kalau shell-mu NODE_ENV=production
npm run build           # compile server.ts -> dist/server.js
OPENCODE_PASSWORD='password-kuat' NODE_ENV=production npm start
```

Buka `http://localhost:3000` untuk halaman status self-install; UI OpenCode ada di `http://localhost:3000/oc`, login Basic Auth user `opencode`.
Folder `data/` dibuat otomatis; kalau `data/opencode/opencode.db` sudah ada
(snapshot bawaan di workspace ini), OpenCode langsung memakainya.

> Mode non-production (tanpa `NODE_ENV=production`) memakai password demo
> `opencode-preview-only` dan workspace `/tmp/opencode-workspace` — hanya
> untuk preview lokal, jangan diekspos.

### Variabel lingkungan

| Variabel | Default | Fungsi |
|---|---|---|
| `PORT` | `3000` | Port publik gateway |
| `OPENCODE_PORT` | `4096` | Port internal OpenCode |
| `OPENCODE_PASSWORD` | *(wajib di production)* | Password Basic Auth OpenCode |
| `OPENCODE_WORKSPACE` | `/workspace` (prod) | Folder kerja default OpenCode |
| `OPENCODE_DATA_HOME` | `<project>/data` | Rumah DB: `<ini>/opencode/opencode.db` |
| `OPENCODE_CONFIG_HOME` | `<data>/config` | Rumah config OpenCode |
| `NODE_ENV` | — | `production` mengunci password fallback |
| `XRAY_ENABLED` | `false` (Docker: `true`) | Spawn Xray VLESS langsung sebagai proses container (root, tanpa Proot) |
| `XRAY_PORT` / `XRAY_WS_PATH` | `10000` / `/xray` | Listen internal + path transport Xray |
| `XRAY_TRANSPORT` | `ws` | Transport: `ws` (default) atau `xhttp` |
| `XRAY_BLOCK_PRIVATE` | `true` | Blokir outbound Xray ke IP privat/loopback/link-local |
| `XRAY_UUID` | *(generate ke `data/xray/uuid` bila kosong)* | UUID VLESS inbound (secret) — set di env publish agar stabil antar cold restart |
| `VLESS_PROXY_URI/ENABLED/PORT` | — | Tidak lagi dipakai (nilai proxy keluar hardcoded di kode); URI diatur dari homepage `/` dan tersimpan di `data/proxy/config.json` |
| `GH_TOKEN` | *(wajib untuk backup/restore)* | Token GitHub untuk backup/restore DB OpenCode (sudah diset di env platform) |
| `BACKUP_REPO/BRANCH/PATH` | `bangsawan02/manus` / `backup` / `backups/opencode.db.gz` | Target backup DB di GitHub (opsional, default hardcoded) |
| `SELFINSTALL_CDP` | `auto` | Mode install engine CDP (Moli): `1`=boot, `auto`=malas saat `/cdp` pertama, `0`=nonaktif |
| `CDP_MAX_SESSIONS` | `4` | Batas sesi CDP paralel (`0` = tanpa batas) |
| `CDP_KEEP_ALIVE_MS` | `0` | Keep-alive default sesi CDP bila client tidak mengirim `?keep_alive=` |
| `PUBLIC_HOST` | *(dari request)* | Host publik share-link; kosong = diturunkan dari `Host`/`X-Forwarded-Host` (publish Manus), env tetap menang bila diisi |
| `XRAY_PUBLIC_PORT` / `XRAY_PUBLIC_TLS` | `443` / `true` | Port & TLS pada share-link |
| `XRAY_PAGE_PASSWORD` | `OPENCODE_PASSWORD` | Password gate khusus halaman URL `/xray` |
| `SELFINSTALL_APT` | `sudo procps git` | Paket apt yang diinstall entrypoint saat boot instance (cold start) |
| `SELFINSTALL_NPM` | *(kosong)* | Paket npm tambahan (mis. `cli@1.2.3`) yang diinstall ke `/workspace/selfinstall` saat boot |
| `SELFINSTALL_SKIP` | *(kosong)* | `1` = lewati self-install boot sepenuhnya |
| `SELFINSTALL_DESKTOP` | `auto` | Desktop `/xfce`: `1` = install saat boot, `auto` = install malas saat pertama diakses, `0` = nonaktif |
| `KASMVNC_PORT` | `6901` | Port internal KasmVNC (loopback saja; publik hanya lewat `/xfce`) |
| `PLAYWRIGHT_VERSION` | `1.66.1` | Versi npm `playwright` yang diinstall `install-desktop.sh` |

## Menjalankan dengan Docker

```bash
cp .env.example .env        # isi OPENCODE_PASSWORD yang kuat
docker build -t opencweb .
docker run -d --name opencweb \
  -p 3000:3000 \
  --env-file .env \
  -e OPENCODE_WORKSPACE=/workspace \
  -v opencweb-workspace:/workspace \
  opencweb
curl http://localhost:3000/readyz   # -> ok
```

Di Docker, `OPENCODE_DATA_HOME=/workspace/data` (volume) sehingga DB persisten
di luar image. Folder `data/` lokal sengaja di-exclude dari build context
(`.dockerignore`) — snapshot DB di workspace **tidak** ikut ter-build ke image.

## Self-install saat boot (cold start)

Entrypoint image adalah `scripts/entrypoint.sh`: ia menjalankan
`scripts/selfinstall.sh` **sekali di awal setiap instance**, lalu
`exec node dist/server.js` (gateway tetap PID 1 dan menerima SIGTERM
langsung).

- Publish/build tidak menjalankan install ini — script hanya di-COPY ke
  image (di layer terakhir Dockerfile, setelah semua `RUN` berat), jadi
  waktu publish praktis tidak bertambah. Yang bertambah adalah cold
  start pertama (untuk paket apt default kira-kira puluhan detik),
  masih jauh di bawah batas startup platform (Cloud Run: 4 menit sampai
  app listen di `$PORT`).
- Isi install diatur env: `SELFINSTALL_APT` (default `sudo procps git`),
  `SELFINSTALL_NPM` (default kosong), `SELFINSTALL_SKIP=1` untuk melewati
  sepenuhnya. Install npm bila diisi masuk ke `/workspace/selfinstall`
  dan binary-nya ditambahkan ke `PATH` sebelum gateway start.
- Idempotent per instance lewat marker
  `/tmp/.opencweb-selfinstalled-<hash daftar paket>`. Instance mati →
  marker dan hasil install hilang (filesystem ephemeral) → cold start
  berikutnya mengulang otomatis dari daftar yang sama.
- Kegagalan install hanya dicatat sebagai peringatan di log; gateway
  tetap start.
- Dependency utama (`@opencode/cli`, `http-proxy`) **tidak** diinstall di
  sini — sudah baked ke image saat docker build (`npm ci` di Dockerfile).
  Jangan jalankan `npm ci` penuh saat boot: lambat, butuh network, dan
  berisiko menembus batas startup. Yang diinstall di sini hanya tool
  tambahan yang memang tidak ada di base image.

## Test build Dockerfile di GitHub Codespaces

Repo ini punya `.devcontainer/` (Docker-in-Docker + Node 22) yang dipakai
Codespace. Caranya: buka repo di GitHub → **Code → Create codespace on main**
→ di terminal Codespace jalankan satu perintah:

```bash
bash scripts/test-docker.sh
```

Script itu me-build image, menjalankan container, lalu smoke-test
`/readyz`, `/healthz`, `/api/xray/status`, dan share-link Xray. UI bisa dibuka
dari tab **Ports** Codespace (port 3000).
Stop/delete Codespace setelah selesai supaya tidak boros menit.
Catatan: sandbox agent pada umumnya tidak bisa menjalankan daemon Docker,
sedangkan Codespace bisa — itu sebabnya test build dilakukan di sini.

## Desktop XFCE di `/xfce`

Desktop XFCE (via KasmVNC) tersedia di rute **`/xfce`** — stack-nya
(XFCE, KasmVNC, Chrome, Playwright) **diinstall saat runtime** oleh
`scripts/install-desktop.sh`, bukan dibakar ke image. Xray dan OpenCode
sengaja tidak termasuk pola ini: keduanya tetap baked ke image saat
docker build dan tidak pernah diinstall ulang oleh self-install.

- **Pemicu**: default `SELFINSTALL_DESKTOP=auto` — kunjungan pertama ke
  `/xfce` (setelah Basic Auth) menjalankan install sekali per instance;
  selama proses berlangsung rute menjawab `503` dan progresnya bisa
  dipantau di `GET /api/xfce/status`. `SELFINSTALL_DESKTOP=1` memasang
  stack ini saat boot instance. `SELFINSTALL_DESKTOP=0` menonaktifkan
  desktop sepenuhnya.
- **Login**: rute `/xfce` meminta Basic Auth yang sama dengan OpenCode,
  dan password KasmVNC user `kasm` **sama persis** dengan
  `OPENCODE_PASSWORD` (gateway membuatnya lewat stdin `kasmvncpasswd`
  tiap desktop distart — tidak disimpan plaintext di env/file).
  KasmVNC sendiri hanya listen di `127.0.0.1:<KASMVNC_PORT>`; publik
  hanya bisa masuk lewat rute gateway `/xfce`.
- **Isi stack**: `xfce4` + `xfce4-taskmanager` + `xfce4-terminal` +
  `dbus-x11`, KasmVNC `.deb` resmi (versi + SHA-256 dipatok di script),
  Google Chrome `.deb` resmi di amd64 (Debian `chromium` di arm64), dan
  npm `playwright` + browser Chromium-nya
  (`PLAYWRIGHT_BROWSERS_PATH`, default `/workspace/selfinstall/ms-playwright`).
- ⚠️ **Kebutuhan sumber daya**: total unduhan stack ini orde >1 GB dan
  sesi XFCE+Chrome itu berat. Spesifikasi instance Manus Autoscale/
  Reserved (1 vCPU, 512 MB RAM, filesystem runtime in-memory) hampir
  pasti tidak mencukupi — install di sana berisiko gagal/OOM dan
  menembus batas startup. Perlakuannya: kegagalan install hanya dicatat
  di log dan rute tetap `503` (gateway tidak ikut mati). Desktop ini
  realistis di Docker host mesin sendiri, VPS, atau Cloud Run dengan
  memori yang memadai.

## Test build Dockerfile

Workflow GitHub Actions (`.github/workflows/docker-build.yml`) telah
dihapus dari repo ini. Verifikasi build Docker dilakukan manual lewat
`scripts/test-docker.sh` di Codespaces (bagian sebelumnya), yang
menjalankan Docker asli: build image lalu smoke-test container
(`/readyz`, `/healthz`, `/api/xray/status`, dan share-link).

## Rute custom (gateway)

Rute bawaan di `server.ts`:

| Method | Rute | Jawaban |
|---|---|---|
| GET/HEAD | `/` | Halaman status self-install (ready/belum, auto-refresh) |
| GET | `/api/selfinstall/status` | Status self-install JSON (marker dasar + desktop) |
| GET | `/api/proxy/status` | Status proxy keluar OpenCode (tanpa URI/secret) |
| POST | `/api/proxy/config` | Simpan URI VLESS eksternal + on/off proxy keluar OpenCode — **wajib Basic Auth** |
| GET | `/api/nvidia/status` | Status koneksi NVIDIA NIM (token ter-masking) |
| POST | `/api/nvidia/config` | Simpan token NVIDIA + model (restart OpenCode) — **wajib Basic Auth** |
| GET | `/api/db/backup/status` | Status backup DB (repo/branch/path + backup terakhir) |
| POST | `/api/db/backup` | Snapshot DB OpenCode (gzip) ke GitHub via `GH_TOKEN` — **wajib Basic Auth** |
| POST | `/api/db/restore` | Restore DB dari GitHub (DB lama disimpan dulu) — **wajib Basic Auth** |
| GET/POST | `/login` | Login gate (form password → cookie session 7 hari) |
| GET | `/logout` | Keluar (hapus cookie session) |
| GET | `/cdp/` | Halaman status CDP (engine Moli) + snippet koneksi |
| GET | `/cdp/health` | Status CDP JSON (ready/provisioning/error, sesi aktif) |
| GET | `/cdp/api` | Info endpoint CDP JSON |
| GET | `/cdp/json/version` | Version JSON dengan `webSocketDebuggerUrl` publik |
| WS | `/cdp/devtools/browser` | CDP WebSocket per-sesi (Bearer/`access_token`, `keep_alive`) |
| WS | `/cdp/browser-run/devtools/browser` | Alias path Cloudflare Browser Run |
| GET | `/readyz` | Cek upstream `/api/info` (dipakai healthcheck platform) |
| GET | `/healthz` | Liveness gateway |
| GET | `/api/gateway/info` | Info gateway + status DB + daftar rute |
| GET | `/api/routes` | Daftar semua rute (statis + dinamis) |
| POST | `/api/routes` | Tambah rute dinamis saat runtime — **wajib Basic Auth** |
| DELETE | `/api/routes/by-id/:id` | Hapus rute dinamis — **wajib Basic Auth** |
| GET | `/api/db/status` | Ukuran DB + jumlah sesi/proyek/pesan |
| GET | `/api/xray/status` | Status Xray (tanpa UUID) |
| GET | `/xray` | URL VLESS sebagai teks — **wajib Basic Auth** |
| GET | `/api/xray/share` | Share-link VLESS NekoBox — **wajib Basic Auth** |
| POST | `/api/echo` | Contoh POST: memantulkan body JSON (contoh pola) |
| WS | `/xray` | WebSocket VLESS Xray (path dipertahankan) |
| * | `/oc/*` | OpenCode upstream (prefix `/oc` di-strip; dokumen HTML disuntik script strip-prefix agar router SPA mengenali rute) |
| * | *(sisanya)* | Diteruskan ke OpenCode upstream (termasuk WebSocket) |

### Menambah rute baru

Tambahkan di bagian **RUTE CUSTOM** dalam `server.ts`:

```ts
registerRoute("GET", "/api/contoh/:id", (_req, res, params, query) => {
  sendJson(res, 200, { id: params.id, q: query.get("q") });
});
```

- Pattern mendukung `:param` per segmen dan `/*` di akhir.
- Method `ALL` untuk semua method.
- Helper tersedia: `sendJson(res, status, body)`, `readJsonBody(req)`, `readRawBody(req)`.
- Rute custom menang atas upstream — jangan pakai pattern yang bentrok dengan
  rute OpenCode sendiri (mis. `/api/info`).

### Rute dinamis tak terbatas (runtime, tanpa rebuild)

Selain rute kode di atas, rute bisa ditambah **saat gateway berjalan** —
jumlahnya tak terbatas, langsung aktif, dan persisten di
`data/dynamic-routes.json` (tetap ada setelah restart/redeploy selama folder
`data/` dipertahankan). Endpoint manajemennya wajib Basic Auth
(`OPENCODE_PASSWORD`):

```bash
# Tambah rute JSON (pattern mendukung :param dan placeholder {{params.x}}/{{query.x}})
curl -u opencode:'<OPENCODE_PASSWORD>' -X POST \
  -H 'content-type: application/json' \
  -d '{"id":"hello","method":"GET","pattern":"/api/hello/:name","action":{"type":"json","body":{"halo":"{{params.name}}"}}}'
# ...langsung bisa diakses:
curl https://<host>/api/hello/dunia

# Hapus lagi:
curl -u opencode:'<OPENCODE_PASSWORD>' -X DELETE https://<host>/api/routes/by-id/hello
```

Jenis `action` yang didukung: `json` (`body` apa pun), `text` (`body`
teks), `redirect` (`location` lokal/URL, mendukung placeholder), dan
`proxy` (`target` http/https, opsional `stripPrefix: true` untuk pattern
`/*`). `method` boleh `GET/POST/PUT/PATCH/DELETE/HEAD/OPTIONS/ALL`.
Pattern `/api/routes` dan `/api/routes/*` dicadangkan untuk manajemen ini.
Rute dinamis dicocokkan paling dulu (bisa menimpa rute statis), jadi pakai
dengan sengaja. Daftar semua rute + definisi dinamis: `GET /api/routes`.

## DB OpenCode di workspace

- Lokasi: `data/opencode/opencode.db` (SQLite/WAL).
- Snapshot awal dibuat dari DB OpenCode yang sedang berjalan dengan
  `node scripts/copy-opencode-db.mjs --force` (pakai `VACUUM INTO`, jadi
  satu file konsisten tanpa file `-wal`/`-shm`).
- Refresh snapshot kapan saja dengan perintah yang sama.
- ⚠️ DB berisi riwayat sesi/chat. **Jangan commit / publish folder `data/`**
  ke tempat publik — sudah di-exclude di `.gitignore` dan `.dockerignore`.
  Tabel credential/akun provider tidak tersalin sebagai secret terpisah;
  sambungkan provider dari UI OpenCode seperti biasa.

## Xray VLESS di `/xray` (NekoBox)

Dockerfile menginstall Xray-core `v26.12.22` (SHA-256 dipatok) ke
`/usr/local/bin/xray`. Dengan `XRAY_ENABLED=true` gateway men-spawn Xray
dengan inbound VLESS WebSocket yang hanya listen internal
(`127.0.0.1:10000`, path `/xray`); publik menjangkaunya lewat **rute
`/xray`** di gateway ini. HTTP GET `/xray` menampilkan URL `vless://` sebagai
teks dan mewajibkan Basic Auth karena URL memuat UUID. WebSocket upgrade pada
path yang sama tetap diteruskan ke Xray.

1. Host publik untuk link: biarkan kosong — gateway menurunkannya dari
   header `Host`/`X-Forwarded-Host` pada request yang masuk, jadi domain
   hasil publish (mis. subdomain Manus yang baru diketahui setelah publish
   atau custom domain yang dipasang belakangan) langsung benar di link.
   Port mengikuti `XRAY_PUBLIC_PORT` bila diset, selain itu dari header
   `Host` atau default 443; skema TLS mengikuti `X-Forwarded-Proto`.
   Untuk mematok hostname sendiri, set `PUBLIC_HOST=example.com` — nilai
   env selalu menang atas header request.
2. Tampilkan/copy URL VLESS (mengandung UUID rahasia, wajib auth):
   ```bash
   curl -u opencode:'<XRAY_PAGE_PASSWORD>' https://example.com/xray
   ```
   Atur `XRAY_PAGE_PASSWORD` di environment/secret Google Cloud; jika kosong,
   gate memakai `OPENCODE_PASSWORD`. Endpoint JSON `GET /api/xray/share` tetap
   memakai `OPENCODE_PASSWORD`.
3. Di **NekoBox**: tambah profil → impor dari clipboard/link di atas.
   Isi manualnya: protokol VLESS, server = `PUBLIC_HOST`, port = 443,
   UUID dari link, encryption `none`, transport `ws`, path `/xray`,
   TLS aktif dengan SNI = host yang sama.

Prasyarat platform publish: rute tersebut harus meneruskan upgrade
WebSocket ke container (UI OpenCode sendiri juga membutuhkannya).
UUID bisa — dan untuk share-link yang stabil **harus** — dipatok lewat env
`XRAY_UUID=<uuid4>` dari secret environment platform hosting (jangan di
Dockerfile, jangan di git). Kalau kosong, UUID digenerate di
`data/xray/uuid` (0600) milik instance itu: di hosting ephemeral
(Autoscale Manus/Cloud Run) file tersebut hilang saat instance mati,
sehingga UUID **berganti tiap cold start** dan juga bisa berbeda antar
instance yang berjalan bersamaan. `config.json` sendiri tidak perlu
dipersist — gateway me-regenerate-nya tiap boot dari UUID + env yang
sama. Proses Xray yang crash otomatis di-respawn gateway dengan backoff
(mulai 2 detik, digandakan sampai maks 30 detik; direset setelah satu
proses bertahan >60 detik). Untuk koneksi yang persisten, hosting
Autoscale tidak direkomendasikan (instance spin-down saat idle memutus
WebSocket) — pakai mode Reserved/min-instance di platform hosting.
Catatan: Xray v26 memberi warning bahwa transpor WebSocket mulai
deprecated (disarankan migrasi XHTTP) — untuk versi terpaut ini VLESS-WS
tetap bekerja dan sudah terverifikasi. Bila client/platform-mu sudah
mendukung XHTTP, set `XRAY_TRANSPORT=xhttp`: config, share-link
(`type=xhttp&mode=auto`), dan routing gateway HTTP di path yang sama ikut
berpindah; mode ini tidak memakai halaman teks di `GET /xray` (share-link
tetap tersedia di `GET /api/xray/share`).

Secara default (`XRAY_BLOCK_PRIVATE=true`) outbound Xray memblokir tujuan
IP privat/loopback/link-local lewat routing rule ke outbound `blackhole`,
sehingga pemegang UUID tidak bisa memakai server ini untuk memindai
layanan internal. Set `XRAY_BLOCK_PRIVATE=false` hanya bila akses LAN
memang disengaja.

## Root container (by design)

Container **sengaja berjalan sebagai root** (`USER root` di Dockerfile):
gateway, OpenCode, dan Xray adalah proses root di dalam container
namespace. Ini keputusan praktis, bukan kelalaian:

- Boot-time self-install (`scripts/selfinstall.sh`) membutuhkan root
  untuk `apt-get` saat instance baru lahir.
- Gateway men-spawn OpenCode dan Xray sebagai child process langsung
  (tanpa Proot, tanpa rootfs terpisah).

Konsekuensinya harus disadari: siapa pun yang memegang
`OPENCODE_PASSWORD` pada praktiknya punya akses root di dalam container
lewat shell/coding agent. Perlindungannya adalah password yang kuat dan
acak, TLS yang diterminasi platform di depan gateway,
`XRAY_BLOCK_PRIVATE=true`, dan UUID Xray yang disimpan `0600` atau
dipin lewat secret env — bukan batasan user di dalam container.
Desktop XFCE/KasmVNC tersedia sebagai install runtime opsional di
`/xfce` (bukan baked — lihat bagian Desktop XFCE); Firefox tidak
disertakan, browser desktopnya Chrome/Chromium.

## Keamanan

- Situs `public` ≠ tanpa auth: OpenCode tetap meminta Basic Auth
  (`opencode` + `OPENCODE_PASSWORD`). Siapa pun yang tahu password bisa memakai
  shell/coding agent (dan pada praktiknya root di dalam container — lihat
  bagian Root container) — pakai password yang kuat dan acak.
- Gateway bicara HTTP polos; terminasi TLS diasumsikan dilakukan platform
  hosting/reverse proxy di depannya.
- Credential tidak dicetak ke log oleh gateway.

## Tautan rujukan

- [Repositori OpenCode](https://github.com/anomalyco/opencode)
- [Dokumentasi server web OpenCode](https://opencode.ai/docs/cli/web/)
- [Xray-core](https://github.com/XTLS/Xray-core/releases)
