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

Buka `http://localhost:3000`, login Basic Auth user `opencode`.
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
| `XRAY_ENABLED` | `false` (Docker: `true`) | Spawn Xray VLESS (langsung sebagai user `node`, tanpa Proot) |
| `XRAY_PORT` / `XRAY_WS_PATH` | `10000` / `/xray` | Listen internal + path transport Xray |
| `XRAY_TRANSPORT` | `ws` | Transport: `ws` (default) atau `xhttp` |
| `XRAY_BLOCK_PRIVATE` | `true` | Blokir outbound Xray ke IP privat/loopback/link-local |
| `XRAY_UUID` | *(generate ke `data/xray/uuid`)* | UUID VLESS (secret!) |
| `PUBLIC_HOST` | *(dari request)* | Host publik share-link; kosong = diturunkan dari `Host`/`X-Forwarded-Host` (publish Manus), env tetap menang bila diisi |
| `XRAY_PUBLIC_PORT` / `XRAY_PUBLIC_TLS` | `443` / `true` | Port & TLS pada share-link |
| `XRAY_PAGE_PASSWORD` | `OPENCODE_PASSWORD` | Password gate khusus halaman URL `/xray` |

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

## Test build Dockerfile di GitHub Actions

Workflow `.github/workflows/docker-build.yml` tersedia: build image lalu
smoke-test container (`/readyz`, `/api/xray/status`, dan share-link).
Push folder project ini ke repo GitHub (folder `data/`, `node_modules/`,
dan `dist/` sudah di-ignore), lalu buka tab **Actions → Docker build test →
Run workflow**. Cara ini yang benar-benar menjalankan Docker asli, karena
sandbox agent pada umumnya (termasuk OpenHands biasa) tidak bisa menjalankan
daemon Docker di dalamnya.

## Rute custom (gateway)

Rute bawaan di `server.ts`:

| Method | Rute | Jawaban |
|---|---|---|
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
UUID bisa dipatok sendiri lewat env `XRAY_UUID=<uuid4>`; kalau kosong,
UUID digenerate sekali dan disimpan di `data/xray/uuid` (0600).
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

## Non-root container

Container berjalan sebagai user `node` non-root, dan Xray kini dijalankan
langsung sebagai user tersebut (tanpa Proot, tanpa rootfs terpisah).
KasmVNC, XFCE, dan Firefox tidak disertakan.

## Keamanan

- Situs `public` ≠ tanpa auth: OpenCode tetap meminta Basic Auth
  (`opencode` + `OPENCODE_PASSWORD`). Siapa pun yang tahu password bisa memakai
  shell/coding agent — pakai password yang kuat dan acak.
- Gateway bicara HTTP polos; terminasi TLS diasumsikan dilakukan platform
  hosting/reverse proxy di depannya.
- Credential tidak dicetak ke log oleh gateway.

## Tautan rujukan

- [Repositori OpenCode](https://github.com/anomalyco/opencode)
- [Dokumentasi server web OpenCode](https://opencode.ai/docs/cli/web/)
- [Xray-core](https://github.com/XTLS/Xray-core/releases)
