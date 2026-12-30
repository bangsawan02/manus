# Kebutuhan produk

## Tujuan dan ruang lingkup
Menjalankan UI Web resmi OpenCode dari rilis tepat `v2.5.1` melalui gateway
TypeScript (`server.ts`) yang bisa diperluas dengan rute custom. Gateway
meneruskan semua rute yang tidak cocok dengan rute custom ke OpenCode,
termasuk WebSocket. Bukan landing page — UI OpenCode upstream dipertahankan.

DB OpenCode disimpan persisten di folder `data/` workspace project
(`OPENCODE_DATA_HOME`), bukan di `$HOME` kontainer, supaya sesi dan riwayat
tidak hilang selama workspace dipertahankan.

Kontainer menyediakan rootfs **Debian 12 (Bookworm)** ruang pengguna berbasis
Proot (`/opt/freeroot/rootfs`) dengan XFCE, KasmVNC, dan Firefox ESR
terinstall dari repo Debian (KasmVNC dari paket .deb resmi Bookworm yang
SHA-256-nya dipatok). Desktop dibuka manual lewat rute gateway `/xfce`;
shell rootfs tetap bisa dibuka manual melalui `proot-start`. Installer
upstream tidak dijalankan otomatis.

Gateway juga menjalankan Xray-core (VLESS + WebSocket) sebagai proxy keluar
yang bisa dihubungkan dari client seperti NekoBox lewat rute `/xray`. UUID
VLESS diset/ digenerate server-side dan hanya dibagikan lewat endpoint
terauntentikasi `GET /api/xray/share`.

## Keamanan
- Kredensial runtime production `OPENCODE_PASSWORD` disimpan sebagai secret
  (env/`--env-file`), tidak masuk ke source, image, log, atau browser bundle.
- Folder `data/` (DB OpenCode, password XFCE, UUID/config Xray) di-exclude
  dari git dan build context Docker.
- Konfigurasi visibilitas situs saat ini `public`; OpenCode tetap meminta
  Basic Auth. Desktop `/xfce` dilindungi login KasmVNC sendiri (user `kasm`).
- Proot memberi root ruang pengguna, bukan hak root pada host/kontainer.
- Rootfs proot adalah Debian Bookworm (debootstrap), XFCE/Firefox ESR dari
  repo Debian resmi, KasmVNC `.deb` dan Xray `.zip` diunduh via HTTPS dan
  diverifikasi SHA-256 yang dipatok di Dockerfile. Proot dari paket Debian.

## Kriteria penerimaan
1. Runtime menjalankan OpenCode `2.5.1` persis.
2. `npm ci && npm run build` berhasil; `dist/server.js` adalah entrypoint.
3. `GET /readyz` sukses hanya ketika `/api/info` OpenCode menjawab sukses
   secara internal; probe publik tidak memerlukan kredensial.
4. Rute custom bisa ditambah di `server.ts` (pattern `:param`, `/*`, method
   `ALL`) dan didahulukan atas proxy upstream.
5. DB OpenCode berada di `data/opencode/opencode.db` dan bisa di-refresh dari
   instance yang berjalan lewat `scripts/copy-opencode-db.mjs`.
6. `proot-start` membuka shell Debian 12 saat diminta dan membagikan
   `/workspace`; tidak dijalankan otomatis.
7. Desktop XFCE (KasmVNC + Firefox ESR) terbuka di rute `/xfce` bila
   `XFCE_ENABLED=true` dan rootfs proot memuat KasmVNC.
8. Xray VLESS-WS mendengarkan internal dan hanya bisa dijangkau publik lewat
   upgrade WebSocket ke rute `/xray`; share-link NekoBox hanya keluar lewat
   `GET /api/xray/share` yang terautentikasi Basic Auth.
9. Deployment tetap menggunakan kontrak Docker (`EXPOSE 3000`, healthcheck
   `/readyz`) dan keterbatasan filesystem dijelaskan.
