"use strict";

/**
 * opencweb-gateway — server.ts
 * ------------------------------
 * Gateway di depan OpenCode Web (upstream, port internal):
 *   - Rute custom di file ini dicocokkan LEBIH DULU.
 *   - /xfce  -> desktop XFCE (KasmVNC di dalam rootfs Debian proot)
 *   - /xray  -> Xray VLESS WebSocket (untuk client seperti NekoBox)
 *   - Semua rute lain (termasuk WebSocket) diteruskan ke OpenCode.
 *   - DB OpenCode disimpan persisten di folder data workspace
 *     (OPENCODE_DATA_HOME, default: <project>/data).
 *
 * Untuk menambah rute baru nanti, lihat bagian "RUTE CUSTOM" di bawah.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import httpProxy from "http-proxy";

// ---------------------------------------------------------------------------
// Konfigurasi (environment)
// ---------------------------------------------------------------------------

const isProduction = process.env.NODE_ENV === "production";
const password =
  process.env.OPENCODE_PASSWORD || (isProduction ? "" : "opencode-preview-only");
if (!password) {
  console.error(
    "OPENCODE_PASSWORD is required in production; refusing to start without authentication.",
  );
  process.exit(1);
}

// __dirname ada di <project>/dist setelah `npm run build`.
const projectRoot = path.basename(__dirname) === "dist" ? path.dirname(__dirname) : __dirname;

const publicPort = validPort(process.env.PORT, 3000);
const upstreamPort = validPort(process.env.OPENCODE_PORT, 4096);
const workspace =
  process.env.OPENCODE_WORKSPACE || (isProduction ? "/workspace" : "/tmp/opencode-workspace");

// DB + konfigurasi OpenCode tinggal di workspace project, bukan di $HOME:
//   data/opencode/opencode.db   <- OPENCODE_DATA_HOME/opencode/opencode.db
//   data/config/opencode/       <- OPENCODE_CONFIG_HOME/opencode/
const dataHome = process.env.OPENCODE_DATA_HOME || path.join(projectRoot, "data");
const configHome = process.env.OPENCODE_CONFIG_HOME || path.join(dataHome, "config");
const dbPath = path.join(dataHome, "opencode", "opencode.db");

fs.mkdirSync(workspace, { recursive: true });
fs.mkdirSync(path.join(dataHome, "opencode"), { recursive: true });
fs.mkdirSync(path.join(configHome, "opencode"), { recursive: true });

function validPort(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : fallback;
}

function envFlag(name: string): boolean {
  const v = (process.env[name] || "").toLowerCase();
  return v === "1" || v === "true" || v === "yes";
}

// --- XFCE / KasmVNC (di dalam rootfs Debian proot) ---
const xfceEnabled = envFlag("XFCE_ENABLED");
const xfceRootfs = process.env.FREEROOT_ROOTFS || "/opt/freeroot/rootfs";
const kasmPort = validPort(process.env.KASMVNC_PORT, 6901);
const xfcePasswordFile = path.join(dataHome, "xfce-password.txt");

// --- Xray VLESS WebSocket (untuk NekoBox dll) ---
const xrayEnabled = envFlag("XRAY_ENABLED");
const xrayPort = validPort(process.env.XRAY_PORT, 10000);
const xrayWsPath = process.env.XRAY_WS_PATH || "/xray";
const xrayDir = path.join(dataHome, "xray");
const xrayConfigPath = path.join(xrayDir, "config.json");
const xrayUuidFile = path.join(xrayDir, "uuid");
fs.mkdirSync(xrayDir, { recursive: true });

// Untuk share-link NekoBox: host publik tempat gateway ini bisa dijangkau.
const publicHost = (process.env.XRAY_PUBLIC_HOST || process.env.PUBLIC_HOST || "").trim();
const xrayPublicPort = validPort(process.env.XRAY_PUBLIC_PORT, 443);
const publicTls = (process.env.XRAY_PUBLIC_TLS || "true").toLowerCase() !== "false";

// ---------------------------------------------------------------------------
// Helper kecil untuk rute custom
// ---------------------------------------------------------------------------

type Params = Record<string, string>;
type RouteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  params: Params,
  query: URLSearchParams,
) => void | Promise<void>;

interface Route {
  method: string; // "GET" | "POST" | ... | "ALL"
  pattern: string; // "/readyz" | "/api/contoh/:id" | "/assets/*"
  handler: RouteHandler;
}

const routes: Route[] = [];

export function registerRoute(method: string, pattern: string, handler: RouteHandler): void {
  routes.push({ method: method.toUpperCase(), pattern, handler });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(payload);
}

function readRawBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody<T = unknown>(req: http.IncomingMessage): Promise<T> {
  const raw = await readRawBody(req);
  return (raw ? JSON.parse(raw) : {}) as T;
}

/** Cocokkan pattern dengan pathname. Mendukung ":param" per segmen dan "/*" di akhir. */
function matchPattern(pattern: string, pathname: string): Params | null {
  const pSegs = pattern.split("/").filter(Boolean);
  const uSegs = pathname.split("/").filter(Boolean);
  const params: Params = {};

  for (let i = 0; i < pSegs.length; i++) {
    const seg = pSegs[i];
    if (seg === "*") {
      params["*"] = uSegs.slice(i).join("/");
      return params;
    }
    if (i >= uSegs.length) return null;
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = decodeURIComponent(uSegs[i]);
    } else if (seg !== uSegs[i]) {
      return null;
    }
  }
  return pSegs.length === uSegs.length ? params : null;
}

function findRoute(method: string, pathname: string): { route: Route; params: Params } | null {
  for (const route of routes) {
    if (route.method !== "ALL" && route.method !== method) continue;
    const params = matchPattern(route.pattern, pathname);
    if (params) return { route, params };
  }
  return null;
}

function routeList(): { method: string; pattern: string }[] {
  return routes.map((r) => ({ method: r.method, pattern: r.pattern }));
}

// ---------------------------------------------------------------------------
// Integrasi dengan OpenCode upstream
// ---------------------------------------------------------------------------

function opencodeBinary(): string {
  const candidates = [
    path.join(projectRoot, "node_modules", ".bin", "opencode"),
    path.join(__dirname, "node_modules", ".bin", "opencode"),
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}

function checkOpenCode(callback: (healthy: boolean) => void): void {
  const authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const request = http.request(
    {
      hostname: "127.0.0.1",
      port: upstreamPort,
      path: "/api/info",
      method: "GET",
      headers: { authorization, accept: "application/json" },
      timeout: 4000,
    },
    (response) => {
      response.resume();
      response.once("end", () => callback(response.statusCode !== undefined && response.statusCode >= 200 && response.statusCode < 300));
    },
  );
  request.once("timeout", () => request.destroy(new Error("health check timeout")));
  request.once("error", () => callback(false));
  request.end();
}

/** Status DB OpenCode di workspace (read-only). Tidak mengembalikan isi sesi/chat. */
function dbStatus(): Record<string, unknown> {
  const base = { path: dbPath, exists: fs.existsSync(dbPath) };
  if (!base.exists) return { ...base, sessions: null, projects: null, messages: null };
  try {
    // node:sqlite tersedia di Node >= 22.5; kalau tidak ada, rute tetap menjawab.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { DatabaseSync } = require("node:sqlite") as typeof import("node:sqlite");
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const count = (table: string): number | null => {
        try {
          const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number };
          return Number(row.c);
        } catch {
          return null;
        }
      };
      return {
        ...base,
        sizeBytes: fs.statSync(dbPath).size,
        sessions: count("session_v2"),
        projects: count("project"),
        messages: count("session_message"),
      };
    } finally {
      db.close();
    }
  } catch (err) {
    return { ...base, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------------------
// Autentikasi Basic (dipakai untuk rute sensitif, mis. share-link Xray)
// ---------------------------------------------------------------------------

function passwordMatches(req: http.IncomingMessage): boolean {
  const header = req.headers.authorization || "";
  if (!header.toLowerCase().startsWith("basic ")) return false;
  let decoded = "";
  try {
    decoded = Buffer.from(header.slice(6).trim(), "base64").toString("utf8");
  } catch {
    return false;
  }
  const sep = decoded.indexOf(":");
  if (sep < 0) return false;
  const given = Buffer.from(decoded.slice(sep + 1));
  const expected = Buffer.from(password);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function requirePassword(req: http.IncomingMessage, res: http.ServerResponse): boolean {
  if (passwordMatches(req)) return true;
  res.writeHead(401, {
    "www-authenticate": 'Basic realm="opencweb-gateway"',
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify({ error: "unauthorized: sertakan Authorization Basic opencode:<OPENCODE_PASSWORD>" }));
  return false;
}

// ---------------------------------------------------------------------------
// Xray VLESS (WebSocket di path /xray, internal di 127.0.0.1:XRAY_PORT)
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function xrayUuid(): string {
  const fromEnv = (process.env.XRAY_UUID || "").trim();
  if (UUID_RE.test(fromEnv)) return fromEnv.toLowerCase();
  try {
    const saved = fs.readFileSync(xrayUuidFile, "utf8").trim().toLowerCase();
    if (UUID_RE.test(saved)) return saved;
  } catch {
    // belum ada, buat baru di bawah
  }
  const generated = crypto.randomUUID();
  fs.writeFileSync(xrayUuidFile, generated + "\n", { mode: 0o600 });
  return generated;
}

function xrayBinary(): string {
  const candidates = [
    process.env.XRAY_BIN || "",
    path.join(projectRoot, "bin", "xray"),
    "/usr/local/bin/xray",
    path.join(__dirname, "node_modules", ".bin", "xray"),
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}

function writeXrayConfig(): string {
  const uuid = xrayUuid();
  const config = {
    log: { loglevel: "warning" },
    inbounds: [
      {
        listen: "127.0.0.1",
        port: xrayPort,
        protocol: "vless",
        settings: {
          clients: [{ id: uuid, level: 0, email: "opencweb@local" }],
          decryption: "none",
        },
        streamSettings: {
          network: "ws",
          security: "none",
          wsSettings: { acceptProxyProtocol: false, path: xrayWsPath },
        },
      },
    ],
    outbounds: [{ protocol: "freedom" }],
  };
  fs.writeFileSync(xrayConfigPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return uuid;
}

function xrayStatus(): Record<string, unknown> {
  return {
    enabled: xrayEnabled,
    running: xrayRunning,
    listen: `127.0.0.1:${xrayPort}`,
    wsPath: xrayWsPath,
    binary: xrayBinary(),
    binaryExists: fs.existsSync(xrayBinary()),
    uuidConfigured: fs.existsSync(xrayUuidFile) || UUID_RE.test(process.env.XRAY_UUID || ""),
    configPath: xrayConfigPath,
  };
}

/** Bangun share-link VLESS untuk ditempel ke NekoBox. UUID hanya keluar bila terautentikasi. */
function xrayShareLink(): Record<string, unknown> {
  if (!publicHost) {
    return {
      error: "PUBLIC_HOST (atau XRAY_PUBLIC_HOST) belum diset; link belum bisa dibuat",
      hint: "Set PUBLIC_HOST ke hostname publik server, mis. PUBLIC_HOST=example.com",
    };
  }
  const uuid = xrayUuid();
  const params = new URLSearchParams({
    encryption: "none",
    type: "ws",
    path: xrayWsPath,
  });
  if (publicTls) {
    params.set("security", "tls");
    params.set("sni", publicHost);
  }
  params.set("host", publicHost);
  const link = `vless://${uuid}@${publicHost}:${xrayPublicPort}?${params.toString()}#opencweb-xray`;
  return {
    link,
    // Render verbatim untuk NekoBox: impor dari clipboard/link di app-nya.
    nekobox: {
      protocol: "VLESS",
      server: publicHost,
      port: xrayPublicPort,
      uuid,
      encryption: "none",
      transport: "ws",
      wsPath: xrayWsPath,
      tls: publicTls,
      sni: publicTls ? publicHost : "",
      allowInsecure: false,
    },
  };
}

// ---------------------------------------------------------------------------
// XFCE / KasmVNC di dalam rootfs Debian proot
// ---------------------------------------------------------------------------

function xfceStatus(): Record<string, unknown> {
  const rootfs = xfceRootfs;
  return {
    enabled: xfceEnabled,
    running: xfceRunning,
    path: "/xfce",
    kasmPort,
    rootfs,
    rootfsExists: fs.existsSync(path.join(rootfs, "usr", "bin", "bash")),
    kasmvncInstalled: fs.existsSync(path.join(rootfs, "usr", "bin", "kasmvncserver")),
    passwordFile: xfcePasswordFile,
    passwordFileExists: fs.existsSync(xfcePasswordFile),
  };
}

/** Password login KasmVNC (user "kasm"): dari env XFCE_PASSWORD, atau generate & simpan 0600. */
function ensureXfcePassword(): string {
  const fromEnv = (process.env.XFCE_PASSWORD || "").trim();
  if (fromEnv) {
    fs.writeFileSync(xfcePasswordFile, fromEnv + "\n", { mode: 0o600 });
    return fromEnv;
  }
  try {
    const saved = fs.readFileSync(xfcePasswordFile, "utf8").trim();
    if (saved) return saved;
  } catch {
    // buat baru di bawah
  }
  const generated = crypto.randomBytes(18).toString("hex");
  fs.writeFileSync(xfcePasswordFile, generated + "\n", { mode: 0o600 });
  console.log(`XFCE: password KasmVNC (user kasm) dibuat di ${xfcePasswordFile}`);
  return generated;
}

// ---------------------------------------------------------------------------
// RUTE CUSTOM — tambah rute sesuka hati di sini.
//
// Urutan: rute di file ini dicocokkan lebih dahulu; yang tidak cocok
// diteruskan ke OpenCode (termasuk semua /api/* milik upstream dan WebSocket).
// Jadi jangan daftarkan pattern yang bentrok dengan rute upstream OpenCode.
//
// Contoh rute baru:
//   registerRoute("GET", "/api/contoh/:id", (_req, res, params) => {
//     sendJson(res, 200, { id: params.id });
//   });
// ---------------------------------------------------------------------------

registerRoute("GET", "/readyz", (_req, res) => {
  checkOpenCode((healthy) => {
    res.writeHead(healthy ? 200 : 503, {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(healthy ? "ok\n" : "not ready\n");
  });
});

registerRoute("GET", "/healthz", (_req, res) => {
  sendJson(res, 200, {
    status: "ok",
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

registerRoute("GET", "/api/gateway/info", (_req, res) => {
  sendJson(res, 200, {
    name: "opencweb-gateway",
    upstream: `http://127.0.0.1:${upstreamPort}`,
    workspace,
    dataHome,
    db: dbStatus(),
    xfce: xfceStatus(),
    xray: xrayStatus(),
    routes: routeList(),
  });
});

registerRoute("GET", "/api/routes", (_req, res) => {
  sendJson(res, 200, { routes: routeList() });
});

registerRoute("GET", "/api/db/status", (_req, res) => {
  sendJson(res, 200, dbStatus());
});

// --- Xray ---
// HTTP biasa ke /xray (bukan upgrade WebSocket): info singkat tanpa secret.
registerRoute("GET", "/xray", (_req, res) => {
  sendJson(res, 200, {
    service: "xray-vless-ws",
    wsPath: xrayWsPath,
    note: "Endpoint ini hanya menerima koneksi WebSocket VLESS (hubungkan lewat NekoBox).",
    shareLinkWithAuth: "GET /api/xray/share (Authorization: Basic opencode:<OPENCODE_PASSWORD>)",
  });
});

registerRoute("GET", "/api/xray/status", (_req, res) => {
  sendJson(res, 200, xrayStatus());
});

// Share-link VLESS untuk NekoBox. Mengandung UUID (secret) -> wajib Basic Auth.
registerRoute("GET", "/api/xray/share", (req, res) => {
  if (!requirePassword(req, res)) return;
  sendJson(res, 200, { publicHost: publicHost || null, publicPort: xrayPublicPort, tls: publicTls, ...xrayShareLink() });
});

// Contoh rute POST: menerima JSON dan memantulkannya kembali.
registerRoute("POST", "/api/echo", async (req, res) => {
  try {
    const raw = await readRawBody(req);
    let echo: unknown = raw;
    try {
      echo = raw ? JSON.parse(raw) : {};
    } catch {
      // bukan JSON: kembalikan sebagai teks mentah
    }
    sendJson(res, 200, { echo, receivedAt: new Date().toISOString() });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

// ---------------------------------------------------------------------------
// Gateway: server publik -> proxy ke OpenCode internal
// ---------------------------------------------------------------------------

let opencode: ChildProcess;
let xray: ChildProcess | undefined;
let xfce: ChildProcess | undefined;
let xrayRunning = false;
let xfceRunning = false;
let server: http.Server;
let stopping = false;

function killChild(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (!child || child.pid === undefined) return;
  try {
    // XFCE di-spawn detached (process group sendiri) supaya anak-anak proot ikut mati.
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // sudah mati
    }
  }
}

function shutdown(signal: NodeJS.Signals): void {
  if (stopping) return;
  stopping = true;
  server?.close();
  opencode?.kill(signal);
  killChild(xray, signal);
  killChild(xfce, signal);
  setTimeout(() => process.exit(0), 1500).unref();
}

function startXray(): void {
  if (!xrayEnabled) return;
  const bin = xrayBinary();
  if (!fs.existsSync(bin)) {
    console.error(`XRAY: binary tidak ditemukan di ${bin}. Build ulang image Docker, atau set XRAY_BIN.`);
    return;
  }
  const uuid = writeXrayConfig();
  xray = spawn(bin, ["run", "-config", xrayConfigPath], { stdio: ["ignore", "inherit", "inherit"] });
  xrayRunning = true;
  console.log(`XRAY: VLESS-WS 127.0.0.1:${xrayPort}${xrayWsPath} (uuid ${uuid.slice(0, 8)}..., detail di ${xrayConfigPath})`);
  xray.once("error", (error) => {
    xrayRunning = false;
    console.error(`XRAY: gagal start: ${error.message}`);
  });
  xray.once("exit", (code, signal) => {
    xrayRunning = false;
    if (!stopping) console.error(`XRAY: proses keluar (code=${code}, signal=${signal}). Gateway tetap jalan; rute /xray akan 502.`);
  });
}

function startXfce(): void {
  if (!xfceEnabled) return;
  const kasmBin = path.join(xfceRootfs, "usr", "bin", "kasmvncserver");
  const startScript = path.join(xfceRootfs, "usr", "local", "bin", "xfce-start");
  if (!fs.existsSync(kasmBin) || !fs.existsSync(startScript)) {
    console.error(
      `XFCE: KasmVNC/xfce-start belum ada di rootfs ${xfceRootfs}. ` +
        "Build image Docker terbaru (Dockerfile menginstall xfce4 + KasmVNC + firefox-esr ke rootfs Debian proot).",
    );
    return;
  }
  ensureXfcePassword();
  xfce = spawn(
    "proot",
    [
      `--rootfs=${xfceRootfs}`,
      "--change-id=1000:1000",
      "-w",
      "/home/kasm",
      "-b",
      "/dev",
      "-b",
      "/proc",
      "-b",
      "/sys",
      "-b",
      "/etc/resolv.conf",
      "-b",
      `${workspace}:/workspace`,
      "-b",
      `${dataHome}:/opencweb-data`,
      "-b",
      "/tmp:/tmp",
      "/usr/bin/env",
      "HOME=/home/kasm",
      "USER=kasm",
      "LOGNAME=kasm",
      "/usr/local/bin/xfce-start",
    ],
    { stdio: ["ignore", "inherit", "inherit"], detached: true },
  );
  xfceRunning = true;
  console.log(`XFCE: KasmVNC starting in proot rootfs ${xfceRootfs} on 127.0.0.1:${kasmPort} (route /xfce)`);
  xfce.once("error", (error) => {
    xfceRunning = false;
    console.error(`XFCE: gagal start proot: ${error.message}`);
  });
  xfce.once("exit", (code, signal) => {
    xfceRunning = false;
    if (!stopping) console.error(`XFCE: proses keluar (code=${code}, signal=${signal}). Gateway tetap jalan; rute /xfce akan 502.`);
  });
}

function main(): void {
  opencode = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", String(upstreamPort)], {
    cwd: workspace,
    env: {
      ...process.env,
      OPENCODE_PASSWORD: password,
      XDG_DATA_HOME: dataHome,
      XDG_CONFIG_HOME: configHome,
    },
    stdio: "ignore",
  });

  opencode.once("error", (error) => {
    console.error(`Could not start the pinned OpenCode server: ${error.message}`);
    process.exit(1);
  });
  opencode.once("exit", (code, signal) => {
    if (!stopping) {
      console.error(`OpenCode process exited unexpectedly (code=${code}, signal=${signal}).`);
      server?.close(() => process.exit(code || 1));
      setTimeout(() => process.exit(1), 2000).unref();
    }
  });

  const makeProxy = (target: string, label: string) => {
    const p = httpProxy.createProxyServer({
      target,
      changeOrigin: true,
      xfwd: true,
      ws: true,
      proxyTimeout: 120_000,
      timeout: 120_000,
    });
    p.on("error", (_error, _request, responseOrSocket) => {
      const maybeResponse = responseOrSocket as http.ServerResponse;
      if (responseOrSocket && typeof maybeResponse.writeHead === "function") {
        if (!maybeResponse.headersSent) {
          maybeResponse.writeHead(502, {
            "content-type": "text/plain; charset=utf-8",
            "cache-control": "no-store",
          });
        }
        maybeResponse.end(`${label} is starting or unavailable. Try again shortly.\n`);
      } else if (responseOrSocket && !responseOrSocket.destroyed) {
        responseOrSocket.destroy();
      }
    });
    return p;
  };

  const proxy = makeProxy(`http://127.0.0.1:${upstreamPort}`, "OpenCode");
  const kasmProxy = makeProxy(`http://127.0.0.1:${kasmPort}`, "XFCE/KasmVNC");
  const xrayProxy = makeProxy(`http://127.0.0.1:${xrayPort}`, "Xray");

  server = http.createServer((request, response) => {
    let pathname = request.url || "/";
    let query = new URLSearchParams();
    let rawSearch = "";
    try {
      const url = new URL(request.url || "/", "http://localhost");
      pathname = url.pathname;
      query = url.searchParams;
      rawSearch = url.search;
    } catch {
      // pakai pathname mentah
    }

    // --- XFCE/KasmVNC di rute /xfce ---
    // Aset web KasmVNC relatif ("./assets/..."), jadi cukup strip prefix /xfce.
    // WebSocket-nya memakai path absolut /websockify di origin root; itu
    // ditangani khusus di handler "upgrade" di bawah.
    if (pathname === "/xfce") {
      response.writeHead(302, { location: `/xfce/${rawSearch}` });
      response.end();
      return;
    }
    if (pathname.startsWith("/xfce/")) {
      request.url = pathname.slice("/xfce".length) + rawSearch;
      kasmProxy.web(request, response);
      return;
    }

    const method = (request.method || "GET").toUpperCase();
    const found = findRoute(method, pathname);
    if (found) {
      Promise.resolve(found.route.handler(request, response, found.params, query)).catch((err) => {
        console.error(`Route ${method} ${pathname} failed:`, err);
        if (!response.headersSent) sendJson(response, 500, { error: "internal error" });
      });
      return;
    }

    // Tidak ada rute custom yang cocok: teruskan ke OpenCode upstream.
    proxy.web(request, response);
  });

  server.on("upgrade", (request, socket, head) => {
    let pathname = request.url || "/";
    let rawSearch = "";
    try {
      const url = new URL(request.url || "/", "http://localhost");
      pathname = url.pathname;
      rawSearch = url.search;
    } catch {
      // pakai pathname mentah
    }

    // Xray VLESS WebSocket: path dipertahankan persis (/xray), sesuai wsSettings.path di config Xray.
    if (pathname === xrayWsPath) {
      xrayProxy.ws(request, socket, head);
      return;
    }
    // WebSocket KasmVNC selalu ke /websockify di root origin (path setting bawaan UI-nya).
    if (pathname === "/websockify") {
      kasmProxy.ws(request, socket, head);
      return;
    }
    if (pathname === "/xfce" || pathname.startsWith("/xfce/")) {
      request.url = pathname.slice("/xfce".length) + rawSearch || "/";
      kasmProxy.ws(request, socket, head);
      return;
    }
    proxy.ws(request, socket, head);
  });
  server.on("error", (error) => {
    console.error(`Public listener failed: ${error.message}`);
    process.exit(1);
  });
  server.listen(publicPort, "0.0.0.0", () => {
    console.log(`opencweb-gateway listening on port ${publicPort} (upstream 127.0.0.1:${upstreamPort})`);
    console.log(`workspace=${workspace} dataHome=${dataHome} db=${dbPath}`);
  });

  startXray();
  startXfce();

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  main();
}

export { routes, opencodeBinary, dbPath, xrayStatus, xfceStatus };
// readJsonBody tersedia untuk rute POST baru yang ditambahkan di file ini.
export { readJsonBody, sendJson };
