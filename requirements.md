# Kebutuhan produk

## Tujuan dan ruang lingkup
Menjalankan UI Web resmi OpenCode dari rilis tepat `v2.5.1` melalui gateway
TypeScript (`server.ts`) yang bisa diperluas dengan rute custom. Gateway
meneruskan semua rute yang tidak cocok dengan rute custom ke OpenCode,
termasuk WebSocket. Bukan landing page — UI OpenCode upstream dipertahankan.

DB OpenCode disimpan persisten di folder `data/` workspace project
(`OPENCODE_DATA_HOME`), bukan di `$HOME` kontainer, supaya sesi dan riwayat
tidak hilang selama workspace dipertahankan.

Kontainer SENGAJA menjalankan gateway, OpenCode, dan Xray sebagai root
di dalam namespace container (tanpa Proot/rootfs terpisah); Firefox
tidak disertakan (browser desktopnya Chrome/Chromium), dan desktop
XFCE/KasmVNC tersedia sebagai install runtime di `/xfce` (bukan baked).
Root dibutuhkan agar boot-time self-install bisa memasang tool
tambahan via apt di setiap instance baru.

Gateway juga menjalankan Xray-core (VLESS; transport WebSocket default,
XHTTP sebagai opsi) sebagai proxy keluar
yang bisa dihubungkan dari client seperti NekoBox lewat rute `/xray`. UUID
VLESS diset/ digenerate server-side dan hanya dibagikan lewat endpoint
terauntentikasi `GET /api/xray/share` atau `GET /xray` (teks `vless://`).

## Keamanan
- Kredensial runtime production `OPENCODE_PASSWORD` disimpan sebagai secret
  (env/`--env-file`), tidak masuk ke source, image, log, atau browser bundle.
- Password halaman `/xray` dikonfigurasi terpisah sebagai secret
  `XRAY_PAGE_PASSWORD`; bila kosong, digunakan `OPENCODE_PASSWORD`.
- Folder `data/` (DB OpenCode, UUID/config Xray) di-exclude
  dari git dan build context Docker.
- Konfigurasi visibilitas situs saat ini `public`; OpenCode tetap meminta
  Basic Auth.
- Container berjalan sebagai root untuk gateway, OpenCode, dan Xray
  (keputusan sadar, lihat di atas): pemegang `OPENCODE_PASSWORD` pada
  praktiknya punya akses root di dalam container, jadi password harus
  kuat dan acak.
- Desktop KasmVNC hanya listen di loopback (`127.0.0.1:<KASMVNC_PORT>`);
  publik hanya lewat rute `/xfce` setelah Basic Auth, dan password
  KasmVNC user `kasm` sama persis dengan `OPENCODE_PASSWORD`.
- Secara default outbound Xray memblokir IP privat/loopback/link-local
  (`XRAY_BLOCK_PRIVATE=true`) agar proxy tidak bisa dipakai memindai
  layanan internal.
- Xray `.zip` diunduh via HTTPS dan diverifikasi dengan SHA-256 yang dipatok
  di Dockerfile.

## Kriteria penerimaan
1. Runtime menjalankan OpenCode `2.5.1` persis.
2. `npm ci && npm run build` berhasil; `dist/server.js` adalah entrypoint.
3. `GET /readyz` sukses hanya ketika `/api/info` OpenCode menjawab sukses
   secara internal; probe publik tidak memerlukan kredensial.
4. Rute custom bisa ditambah di `server.ts` (pattern `:param`, `/*`, method
   `ALL`) dan didahulukan atas proxy upstream.
5. DB OpenCode berada di `data/opencode/opencode.db` dan bisa di-refresh dari
   instance yang berjalan lewat `scripts/copy-opencode-db.mjs`.
6. Container berjalan sebagai root (disengaja); Xray dijalankan langsung
   (tanpa wrapper Proot).
7. Xray VLESS mendengarkan internal dan hanya bisa dijangkau publik lewat
   rute `/xray` (upgrade WebSocket pada mode `ws`, stream HTTP pada mode
   `xhttp`); HTTP GET `/xray` pada mode `ws` menampilkan URL VLESS teks
   dengan `XRAY_PAGE_PASSWORD` (fallback ke `OPENCODE_PASSWORD`), dan
   `GET /api/xray/share` mengembalikan JSON dengan Basic Auth OpenCode.
8. Deployment tetap menggunakan kontrak Docker (`EXPOSE 3000`, healthcheck
   `/readyz`) dan keterbatasan filesystem dijelaskan.
9. Entrypoint menjalankan self-install yang idempotent di awal setiap
   instance: cold restart memasang ulang tool tambahan dari daftar env
   (`SELFINSTALL_APT`/`SELFINSTALL_NPM`), kegagalan install tidak
   menggagalkan startup gateway, dan publish/build tidak menjalankan
   install tersebut (script hanya di-COPY ke image).
10. Xray yang crash di-respawn gateway dengan backoff (2s → maks 30s,
    direset setelah bertahan >60s); UUID stabil antar cold restart hanya
    bila `XRAY_UUID` dipin dari secret env platform.
11. Desktop XFCE/KasmVNC/Chrome/Playwright tersedia di rute `/xfce`
    sebagai install runtime (bukan baked; Xray dan OpenCode tetap baked
    dan tidak diinstall ulang oleh self-install): mode
    `SELFINSTALL_DESKTOP` `auto` memasang malas saat akses pertama
    terautentikasi, `1` saat boot, `0` menonaktifkan; password KasmVNC
    sama dengan `OPENCODE_PASSWORD`.
