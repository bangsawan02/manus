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
│                               (+ XFCE/KasmVNC di /xfce, Xray VLESS di /xray)
├── xfce-start.sh           ← dijalankan DI DALAM proot untuk start KasmVNC+XFCE
├── xfce/                   ← kasmvnc.yaml, xstartup, helpers.rc (masuk rootfs)
├── scripts/copy-opencode-db.mjs  ← refresh snapshot DB dari OpenCode yang jalan
├── Dockerfile              ← build production (multi-stage, dist/server.js);
│                             menginstall XFCE+KasmVNC+Firefox-ESR ke proot Debian
│                             dan Xray-core ke image
├── proot-start.sh          ← shell Debian 12 proot (opsional, manual)
├── package.json / package-lock.json
├── tsconfig.json
├── requirements.md
├── architecture.md
└── data/                   ← TIDAK masuk git/image (lihat .gitignore/.dockerignore)
    ├── opencode/opencode.db   ← DB OpenCode (sesi, pesan, katalog model)
    ├── config/opencode/       ← konfigurasi OpenCode
    ├── xfce-password.txt      ← password KasmVNC (digenerate bila XFCE_PASSWORD kosong)
    └── xray/                  ← uuid + config.json Xray (0600)
```

Arsitektur runtime:

```
Browser ──► server.ts gateway (:3000)
              │ rute custom cocok? → handler di server.ts
              │ /xfce/*            → KasmVNC (127.0.0.1:6901, di proot Debian)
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
| `XFCE_ENABLED` | `false` (Docker: `true`) | Spawn KasmVNC+XFCE di proot |
| `FREEROOT_ROOTFS` | `/opt/freeroot/rootfs` | Rootfs Debian proot |
| `KASMVNC_PORT` | `6901` | Port internal KasmVNC (loopback) |
| `XFCE_PASSWORD` | *(generate)* | Password KasmVNC user `kasm` |
| `XRAY_ENABLED` | `false` (Docker: `true`) | Spawn Xray VLESS-WS |
| `XRAY_PORT` / `XRAY_WS_PATH` | `10000` / `/xray` | Listen internal + path WS Xray |
| `XRAY_UUID` | *(generate ke `data/xray/uuid`)* | UUID VLESS (secret!) |
| `PUBLIC_HOST` | — | Host publik untuk share-link NekoBox |
| `XRAY_PUBLIC_PORT` / `XRAY_PUBLIC_TLS` | `443` / `true` | Port & TLS pada share-link |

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
`/readyz`, `/api/xray/status`, share-link Xray, dan `/xfce/`. UI bisa dibuka
dari tab **Ports** Codespace (port 3000); desktop di `<url>/xfce`.
Stop/delete Codespace setelah selesai supaya tidak boros menit.
Catatan: sandbox agent pada umumnya tidak bisa menjalankan daemon Docker,
sedangkan Codespace bisa — itu sebabnya test build dilakukan di sini.

## Test build Dockerfile di GitHub Actions

Workflow `.github/workflows/docker-build.yml` tersedia: build image lalu
smoke-test container (`/readyz`, `/api/xray/status`, share-link, `/xfce/`).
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
| GET | `/api/routes` | Daftar semua rute custom |
| GET | `/api/db/status` | Ukuran DB + jumlah sesi/proyek/pesan |
| GET | `/api/xray/status` | Status Xray (tanpa UUID) |
| GET | `/api/xray/share` | Share-link VLESS NekoBox — **wajib Basic Auth** |
| POST | `/api/echo` | Contoh POST: memantulkan body JSON (contoh pola) |
| GET | `/xfce` → `/xfce/` | Desktop XFCE/KasmVNC (proxy + strip prefix) |
| WS | `/xray` | WebSocket VLESS Xray (path dipertahankan) |
| WS | `/websockify`, `/xfce/websockify` | WebSocket desktop KasmVNC |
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

## Desktop XFCE di `/xfce`

Rootfs proot-nya **Debian 12** (bukan Ubuntu). Saat image di-build, Dockerfile
membuat rootfs itu dengan `debootstrap`, lalu menginstall lewat proot:
`xfce4`, `firefox-esr`, dan KasmVNC (`.deb` resmi Bookworm, SHA-256 dipatok).
Saat gateway jalan dengan `XFCE_ENABLED=true`, KasmVNC+XFCE di-spawn sebagai
user `kasm` di dalam proot dan hanya listen di loopback; gateway
mengeksposnya di rute **`/xfce`** (prefix di-strip sebelum diproxy).

- Buka `<host-publik-mu>/xfce` → login KasmVNC user **`kasm`**.
- Password: dari env `XFCE_PASSWORD`, atau digenerate gateway saat pertama
  start dan disimpan di `data/xfce-password.txt` (0600) — baca nilainya
  lewat Shell OpenCode / file manager workspace.
- Browser default di desktop adalah **Firefox ESR** (sudah di-set di
  `helpers.rc` + shortcut di Desktop).
- WebSocket desktop memakai path `/websockify` di root origin; gateway
  sudah merutekannya ke KasmVNC khusus untuk path itu.

## Xray VLESS di `/xray` (NekoBox)

Dockerfile menginstall Xray-core `v26.12.22` (SHA-256 dipatok) ke
`/usr/local/bin/xray`. Dengan `XRAY_ENABLED=true` gateway men-spawn Xray
dengan inbound VLESS WebSocket yang hanya listen internal
(`127.0.0.1:10000`, path `/xray`); publik menjangkaunya lewat **rute
`/xray`** di gateway ini (upgrade WebSocket diteruskan apa adanya).

1. Set host publikmu, mis. di `.env`: `PUBLIC_HOST=example.com`
   (port TLS mengikuti `XRAY_PUBLIC_PORT` default 443 dan
   `XRAY_PUBLIC_TLS=true`).
2. Ambil share-link (mengandung UUID rahasia, wajib auth):
   ```bash
   curl -u opencode:'<OPENCODE_PASSWORD>' https://example.com/api/xray/share
   ```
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
tetap bekerja dan sudah terverifikasi.

## Proot opsional

Di image Docker ada `proot-start` untuk membuka shell Debian 12 userland
dengan `/workspace` terbagi. Ini **bukan root host** — `-0` hanya emulasi root
di dalam rootfs proot, tetap dibatasi kontainer.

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
- [KasmVNC](https://github.com/kasmtech/KasmVNC/releases) · [Xray-core](https://github.com/XTLS/Xray-core/releases)
