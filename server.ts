"use strict";

/**
 * opencweb-gateway — server.ts
 * ------------------------------
 * Gateway di depan OpenCode Web (upstream, port internal):
 *   - Rute custom di file ini dicocokkan LEBIH DULU.
 *   - /xray  -> Xray VLESS WebSocket (untuk client seperti NekoBox)
 *   - /xfce  -> desktop XFCE via KasmVNC (install malas saat pertama diakses)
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
const xrayPagePassword = process.env.XRAY_PAGE_PASSWORD || password;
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

// --- Xray VLESS WebSocket (untuk NekoBox dll) ---
const xrayEnabled = envFlag("XRAY_ENABLED");
const xrayPort = validPort(process.env.XRAY_PORT, 10000);
const xrayWsPath = process.env.XRAY_WS_PATH || "/xray";
// Transport: "ws" (default, kompatibel luas) atau "xhttp" (transport baru Xray).
const xrayTransport = (process.env.XRAY_TRANSPORT || "ws").toLowerCase() === "xhttp" ? "xhttp" : "ws";
// Blokir tujuan IP privat dari outbound Xray (anti-SSRF lewat proxy sendiri).
const xrayBlockPrivate = (process.env.XRAY_BLOCK_PRIVATE || "true").toLowerCase() !== "false";
const xrayDir = path.join(dataHome, "xray");
const xrayConfigPath = path.join(xrayDir, "config.json");
const xrayUuidFile = path.join(xrayDir, "uuid");
fs.mkdirSync(xrayDir, { recursive: true });

// --- Desktop XFCE/KasmVNC di /xfce (install runtime, BUKAN baked) ---
// Berbeda dengan Xray/OpenCode yang baked ke image saat docker build,
// stack desktop (XFCE + KasmVNC + Chrome + Playwright) dipasang
// saat runtime oleh scripts/install-desktop.sh:
//   SELFINSTALL_DESKTOP=1     -> install + start saat boot instance
//   SELFINSTALL_DESKTOP=auto  -> install malas saat /xfce pertama diakses (default)
//   SELFINSTALL_DESKTOP=0     -> desktop nonaktif total
const desktopMode = (process.env.SELFINSTALL_DESKTOP || "auto").toLowerCase();
const xfceEnabled = desktopMode !== "0";
const kasmPort = validPort(process.env.KASMVNC_PORT, 6901);
const xfcePath = "/xfce";
const kasmUser = "kasm";
const kasmHome = "/home/kasm";
const npmPrefixDir = process.env.SELFINSTALL_NPM_PREFIX || "/workspace/selfinstall";
const playwrightBrowsersPath =
  process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(npmPrefixDir, "ms-playwright");

// Untuk share-link NekoBox: host publik tempat gateway ini bisa dijangkau.
// Boleh dikosongkan — saat request masuk (mis. setelah publish di Manus yang
// domainnya baru diketahui sesudahnya), host diturunkan dari header request.
const envPublicHost = (process.env.XRAY_PUBLIC_HOST || process.env.PUBLIC_HOST || "").trim();
const xrayPublicPort = validPort(process.env.XRAY_PUBLIC_PORT, 443);
const publicTls = (process.env.XRAY_PUBLIC_TLS || "true").toLowerCase() !== "false";

function firstHeader(value: string | string[] | undefined): string {
  const v = Array.isArray(value) ? value[0] : value;
  return (v || "").split(",")[0].trim();
}

/** Host/port/TLS publik untuk share-link: env menang, else header request (Host/X-Forwarded-*). */
function publicHostForRequest(req?: http.IncomingMessage): { host: string; port: number; tls: boolean } {
  let rawHost = envPublicHost;
  let portFromHost: number | undefined;
  if (!rawHost && req) {
    rawHost = firstHeader(req.headers["x-forwarded-host"]) || firstHeader(req.headers.host);
  }
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) {
      const rest = host.slice(end + 1);
      if (rest.startsWith(":") && /^\d+$/.test(rest.slice(1))) portFromHost = Number(rest.slice(1));
      host = host.slice(0, end + 1);
    }
  } else if (host.includes(":")) {
    const idx = host.lastIndexOf(":");
    const tail = host.slice(idx + 1);
    if (/^\d+$/.test(tail)) {
      portFromHost = Number(tail);
      host = host.slice(0, idx);
    }
  }
  const envPortSet = process.env.XRAY_PUBLIC_PORT !== undefined && process.env.XRAY_PUBLIC_PORT !== "";
  const port = envPortSet ? xrayPublicPort : (portFromHost ?? xrayPublicPort);
  let tls = publicTls;
  if (req) {
    const proto = firstHeader(req.headers["x-forwarded-proto"]).toLowerCase();
    if (proto === "https") tls = true;
    else if (proto === "http") tls = false;
  }
  return { host, port, tls };
}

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
  // Rute dinamis (runtime) didahulukan, lalu rute kode statis di file ini.
  for (const route of [...dynamicRoutes, ...routes]) {
    if (route.method !== "ALL" && route.method !== method) continue;
    const params = matchPattern(route.pattern, pathname);
    if (params) return { route, params };
  }
  return null;
}

function routeList(): { method: string; pattern: string }[] {
  return [...dynamicRoutes, ...routes].map((r) => ({ method: r.method, pattern: r.pattern }));
}

// ---------------------------------------------------------------------------
// Rute dinamis tak terbatas (runtime, tanpa rebuild/restart)
// ---------------------------------------------------------------------------
// Ditambahkan lewat POST /api/routes (wajib Basic Auth) dan disimpan persisten
// di data/dynamic-routes.json, jadi tetap aktif setelah gateway restart.
// Aksi deklaratif yang didukung: "json" | "text" | "redirect" | "proxy".
// String dalam body/location boleh memakai placeholder {{params.x}} dan
// {{query.x}}. Tidak ada batas jumlah rute selain memori proses.

type DynamicAction =
  | { type: "json"; status?: number; body?: unknown }
  | { type: "text"; status?: number; body?: string }
  | { type: "redirect"; status?: number; location: string }
  | { type: "proxy"; target: string; stripPrefix?: boolean };

interface DynamicRouteDef {
  id: string;
  method: string;
  pattern: string;
  action: DynamicAction;
}

const dynamicRoutes: Route[] = [];
const dynamicDefs: DynamicRouteDef[] = [];
const dynamicFile = path.join(dataHome, "dynamic-routes.json");
type AnyProxy = ReturnType<typeof httpProxy.createProxyServer>;
const dynamicProxyCache = new Map<string, AnyProxy>();
const DYNAMIC_RESERVED = ["/api/routes", "/api/routes/"];

function substituteDeep(value: unknown, params: Params, query: URLSearchParams): unknown {
  if (typeof value === "string") {
    return value.replace(/\{\{(params|query)\.([^}]+)\}\}/g, (_m, kind: string, key: string) => {
      const v = kind === "params" ? params[key] : query.get(key);
      return v ?? "";
    });
  }
  if (Array.isArray(value)) return value.map((v) => substituteDeep(v, params, query));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = substituteDeep(v, params, query);
    }
    return out;
  }
  return value;
}

function getDynamicProxy(target: string): AnyProxy {
  let p = dynamicProxyCache.get(target);
  if (!p) {
    p = httpProxy.createProxyServer({ target, changeOrigin: true, xfwd: true, ws: true, timeout: 120_000 });
    p.on("error", (_e, _req, resOrSocket) => {
      const r = resOrSocket as http.ServerResponse;
      if (resOrSocket && typeof r.writeHead === "function") {
        if (!r.headersSent) r.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        r.end("dynamic proxy target unavailable\n");
      } else if (resOrSocket) {
        (resOrSocket as unknown as { destroy?: () => void }).destroy?.();
      }
    });
    dynamicProxyCache.set(target, p);
  }
  return p;
}

function dynamicHandler(def: DynamicRouteDef): RouteHandler {
  return (req, res, params, query) => {
    const a = def.action;
    if (a.type === "json") {
      sendJson(res, a.status ?? 200, substituteDeep(a.body ?? {}, params, query));
    } else if (a.type === "text") {
      res.writeHead(a.status ?? 200, {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(String(substituteDeep(a.body ?? "", params, query)));
    } else if (a.type === "redirect") {
      res.writeHead(a.status ?? 302, { location: String(substituteDeep(a.location, params, query)) });
      res.end();
    } else {
      const rawUrl = req.url || "/";
      const q = rawUrl.includes("?") ? rawUrl.slice(rawUrl.indexOf("?")) : "";
      if (a.stripPrefix) {
        req.url = "/" + (params["*"] ?? "") + q;
      }
      getDynamicProxy(a.target).web(req, res);
    }
  };
}

function validateDynamicRoute(input: unknown): DynamicRouteDef {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("body harus berupa objek JSON");
  }
  const o = input as Record<string, unknown>;
  const method = String(o.method ?? "GET").toUpperCase();
  const allowedMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"];
  if (!allowedMethods.includes(method)) throw new Error(`method tidak didukung: ${method}`);
  const pattern = String(o.pattern ?? "");
  if (!pattern.startsWith("/") || pattern.length > 200 || /\s/.test(pattern)) {
    throw new Error("pattern harus diawali '/' dan tanpa spasi (maks 200 karakter)");
  }
  if (DYNAMIC_RESERVED.some((p) => pattern === p || pattern.startsWith("/api/routes/"))) {
    throw new Error("pattern /api/routes/* adalah endpoint manajemen dan tidak boleh didaftarkan dinamis");
  }
  const rawAction = (o.action ?? {}) as Record<string, unknown>;
  const type = String(rawAction.type ?? "");
  const status = rawAction.status === undefined ? undefined : Number(rawAction.status);
  if (status !== undefined && (!Number.isInteger(status) || status < 100 || status > 599)) {
    throw new Error("action.status harus bilangan 100-599");
  }
  let action: DynamicAction;
  if (type === "json") {
    action = { type, status, body: rawAction.body ?? {} };
  } else if (type === "text") {
    action = { type, status, body: String(rawAction.body ?? "") };
  } else if (type === "redirect") {
    const location = String(rawAction.location ?? "");
    const isLocal = location.startsWith("/") && !location.startsWith("//");
    let isUrl = false;
    try {
      const u = new URL(location);
      isUrl = u.protocol === "http:" || u.protocol === "https:";
    } catch { /* bukan URL absolut */ }
    if (!location || (!isLocal && !isUrl)) throw new Error("action.location harus path lokal (/...) atau URL http(s)");
    action = { type, status, location };
  } else if (type === "proxy") {
    const target = String(rawAction.target ?? "");
    let u: URL;
    try {
      u = new URL(target);
    } catch {
      throw new Error("action.target harus URL http(s) yang valid");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("action.target harus http/https");
    action = { type, target, stripPrefix: rawAction.stripPrefix === true };
  } else {
    throw new Error("action.type harus salah satu: json | text | redirect | proxy");
  }

  let id = String(o.id ?? "").trim();
  if (!id) {
    id = `${method.toLowerCase()}-${pattern}`.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) throw new Error("id hanya boleh aksara A-Za-z0-9._- (maks 64)");
  let unique = id;
  let n = 2;
  while (dynamicDefs.some((d) => d.id === unique)) unique = `${id}-${n++}`;
  return { id: unique, method, pattern, action };
}

function saveDynamicRoutes(): void {
  fs.writeFileSync(dynamicFile, JSON.stringify(dynamicDefs, null, 2) + "\n", { mode: 0o600 });
}

function registerDynamicRoute(def: DynamicRouteDef): void {
  dynamicDefs.push(def);
  dynamicRoutes.push({ method: def.method, pattern: def.pattern, handler: dynamicHandler(def) });
}

function unregisterDynamicRoute(id: string): boolean {
  const i = dynamicDefs.findIndex((d) => d.id === id);
  if (i < 0) return false;
  dynamicDefs.splice(i, 1);
  dynamicRoutes.splice(i, 1);
  saveDynamicRoutes();
  return true;
}

function loadDynamicRoutes(): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(dynamicFile, "utf8"));
  } catch {
    return; // belum ada / belum valid: mulai kosong
  }
  if (!Array.isArray(parsed)) {
    console.error(`Rute dinamis: ${dynamicFile} bukan array, diabaikan`);
    return;
  }
  for (const item of parsed) {
    try {
      registerDynamicRoute(validateDynamicRoute(item));
    } catch (err) {
      console.error(`Rute dinamis dilewati: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (dynamicDefs.length) console.log(`Rute dinamis dimuat: ${dynamicDefs.length} dari ${dynamicFile}`);
}

loadDynamicRoutes();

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

function passwordMatches(req: http.IncomingMessage, expectedPassword = password): boolean {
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
  const expected = Buffer.from(expectedPassword);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function requirePassword(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  expectedPassword = password,
): boolean {
  if (passwordMatches(req, expectedPassword)) return true;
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
        streamSettings:
          xrayTransport === "xhttp"
            ? {
                network: "xhttp",
                security: "none",
                xhttpSettings: { path: xrayWsPath },
              }
            : {
                network: "ws",
                security: "none",
                wsSettings: { acceptProxyProtocol: false, path: xrayWsPath },
              },
      },
    ],
    routing: xrayBlockPrivate
      ? {
          // IPIfNonMatch: resolve dulu agar rule IP kena juga untuk nama domain.
          domainStrategy: "IPIfNonMatch",
          rules: [
            {
              type: "field",
              ip: [
                "10.0.0.0/8",
                "172.16.0.0/12",
                "192.168.0.0/16",
                "127.0.0.0/8",
                "169.254.0.0/16",
                "100.64.0.0/10",
                "::1/128",
                "fc00::/7",
                "fe80::/10",
              ],
              outboundTag: "blocked",
            },
          ],
        }
      : undefined,
    outbounds: [
      { tag: "direct", protocol: "freedom" },
      ...(xrayBlockPrivate ? [{ tag: "blocked", protocol: "blackhole" }] : []),
    ],
  };
  fs.writeFileSync(xrayConfigPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return uuid;
}

function xrayStatus(): Record<string, unknown> {
  return {
    enabled: xrayEnabled,
    running: xrayRunning,
    listen: `127.0.0.1:${xrayPort}`,
    transport: xrayTransport,
    blockPrivate: xrayBlockPrivate,
    wsPath: xrayWsPath,
    binary: xrayBinary(),
    binaryExists: fs.existsSync(xrayBinary()),
    uuidConfigured: fs.existsSync(xrayUuidFile) || UUID_RE.test(process.env.XRAY_UUID || ""),
    configPath: xrayConfigPath,
  };
}

/** Bangun share-link VLESS untuk ditempel ke NekoBox. UUID hanya keluar bila terautentikasi. */
function xrayShareLink(req?: http.IncomingMessage): Record<string, unknown> {
  const derived = publicHostForRequest(req);
  if (!derived.host) {
    return {
      error: "Host publik belum diketahui (PUBLIC_HOST kosong dan tidak ada Host header)",
      hint: "Set PUBLIC_HOST ke hostname publik server, mis. PUBLIC_HOST=example.com — atau panggil lewat domain publish-mu agar host diturunkan dari request",
    };
  }
  const uuid = xrayUuid();
  const params = new URLSearchParams({
    encryption: "none",
    type: xrayTransport,
    path: xrayWsPath,
  });
  if (xrayTransport === "xhttp") params.set("mode", "auto");
  if (derived.tls) {
    params.set("security", "tls");
    params.set("sni", derived.host);
  }
  params.set("host", derived.host);
  const link = `vless://${uuid}@${derived.host}:${derived.port}?${params.toString()}#opencweb-xray`;
  return {
    link,
    // Render verbatim untuk NekoBox: impor dari clipboard/link di app-nya.
    nekobox: {
      protocol: "VLESS",
      server: derived.host,
      port: derived.port,
      uuid,
      encryption: "none",
      transport: xrayTransport,
      wsPath: xrayWsPath,
      tls: derived.tls,
      sni: derived.tls ? derived.host : "",
      allowInsecure: false,
    },
  };
}

// ---------------------------------------------------------------------------
// Desktop XFCE/KasmVNC di /xfce (install runtime, bukan baked — lihat
// scripts/install-desktop.sh). Xray & OpenCode TIDAK ikut pola ini:
// keduanya baked ke image saat docker build dan tidak pernah diinstall
// ulang oleh self-install.
// ---------------------------------------------------------------------------

function desktopInstalled(): boolean {
  return fs.existsSync("/usr/bin/kasmvncserver") && fs.existsSync("/usr/bin/startxfce4");
}

function chromeInstalled(): boolean {
  return fs.existsSync("/usr/bin/google-chrome") || fs.existsSync("/usr/bin/chromium");
}

function playwrightInstalled(): boolean {
  return (
    fs.existsSync(path.join(npmPrefixDir, "node_modules", ".bin", "playwright")) &&
    fs.existsSync(playwrightBrowsersPath)
  );
}

function xfceStatus(): Record<string, unknown> {
  return {
    enabled: xfceEnabled,
    mode: desktopMode,
    running: xfceRunning,
    installing: desktopInstalling,
    path: xfcePath,
    kasmPort,
    kasmvncInstalled: fs.existsSync("/usr/bin/kasmvncserver"),
    xfceInstalled: desktopInstalled(),
    chromeInstalled: chromeInstalled(),
    playwrightInstalled: playwrightInstalled(),
    playwrightBrowsersPath,
    kasmUser,
  };
}

/** uid/gid user "kasm" dari /etc/passwd (fallback 1001:1001, dibuat install-desktop.sh). */
function kasmIds(): { uid: number; gid: number } {
  try {
    for (const line of fs.readFileSync("/etc/passwd", "utf8").split("\n")) {
      const parts = line.split(":");
      if (parts[0] === kasmUser) {
        const uid = Number(parts[2]);
        const gid = Number(parts[3]);
        if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid };
      }
    }
  } catch {
    // fallback di bawah
  }
  return { uid: 1001, gid: 1001 };
}

/**
 * Tulis password KasmVNC user "kasm" ke ~/.kasmpasswd.
 * Passwordnya SAMA PERSIS dengan OPENCODE_PASSWORD (sengaja, satu
 * password untuk semuanya), diserahkan lewat stdin kasmvncpasswd —
 * tidak lewat argv, env, maupun file plaintext.
 */
function ensureDesktopPassword(): Promise<boolean> {
  return new Promise((resolve) => {
    const { uid, gid } = kasmIds();
    const child = spawn("kasmvncpasswd", ["-u", kasmUser, "-w"], {
      uid,
      gid,
      stdio: ["pipe", "ignore", "inherit"],
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: kasmHome,
        USER: kasmUser,
        LOGNAME: kasmUser,
      },
    });
    let settled = false;
    const done = (ok: boolean) => {
      if (!settled) {
        settled = true;
        resolve(ok);
      }
    };
    child.once("error", (error) => {
      console.error(`XFCE: gagal menjalankan kasmvncpasswd: ${error.message}`);
      done(false);
    });
    child.once("exit", (code) => done(code === 0));
    if (!child.stdin) {
      done(false);
      return;
    }
    child.stdin.once("error", () => {});
    child.stdin.end(`${password}\n${password}\n`);
  });
}

function startDesktop(): void {
  if (!xfceEnabled || xfceRunning || desktopStarting) return;
  if (!desktopInstalled()) {
    console.error(
      "XFCE: stack desktop belum terinstall. Install terjadi otomatis saat /xfce pertama diakses, atau saat boot bila SELFINSTALL_DESKTOP=1.",
    );
    return;
  }
  const startScript = path.join(projectRoot, "scripts", "xfce-start.sh");
  if (!fs.existsSync(startScript)) {
    console.error(`XFCE: scripts/xfce-start.sh tidak ditemukan di ${startScript}`);
    return;
  }
  const { uid, gid } = kasmIds();
  desktopStarting = true;
  void ensureDesktopPassword().then((ok) => {
    desktopStarting = false;
    if (!ok || stopping || xfceRunning) {
      if (!ok) console.error("XFCE: password KasmVNC gagal dibuat; desktop tidak distart");
      return;
    }
    xfce = spawn("sh", [startScript], {
      uid,
      gid,
      // Process group sendiri supaya killChild(-pid) saat shutdown ikut
      // mematikan pohon KasmVNC/XFCE di bawahnya.
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
        HOME: kasmHome,
        USER: kasmUser,
        LOGNAME: kasmUser,
        DISPLAY: ":1",
        LANG: process.env.LANG || "C.UTF-8",
        PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath,
      },
    });
    xfceRunning = true;
    console.log(`XFCE: KasmVNC starting on 127.0.0.1:${kasmPort} (route ${xfcePath}, password = OPENCODE_PASSWORD)`);
    xfce.once("error", (error) => {
      xfceRunning = false;
      console.error(`XFCE: gagal start: ${error.message}`);
    });
    xfce.once("exit", (code, signal) => {
      xfceRunning = false;
      if (stopping) return;
      console.error(`XFCE: proses keluar (code=${code}, signal=${signal}). Restart dalam 3 detik...`);
      setTimeout(startDesktop, 3000);
    });
  });
}

/**
 * Picu install desktop malas (sekali per proses gateway). Dipakai handler
 * /xfce saat stack belum terpasang: user mendapat 503 "sedang diinstall",
 * dan setelah script selesai desktop langsung distart.
 */
function triggerDesktopInstall(): void {
  if (desktopInstalling) return;
  const script = path.join(projectRoot, "scripts", "install-desktop.sh");
  if (!fs.existsSync(script)) {
    console.error(`XFCE: scripts/install-desktop.sh tidak ditemukan di ${script}`);
    return;
  }
  desktopInstalling = true;
  console.log("XFCE: menginstall stack desktop (pertama kali; bisa beberapa menit)...");
  const child = spawn("sh", [script], {
    cwd: projectRoot,
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: playwrightBrowsersPath },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.once("error", (error) => {
    desktopInstalling = false;
    console.error(`XFCE: gagal menjalankan install-desktop.sh: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    desktopInstalling = false;
    if (code === 0) {
      console.log("XFCE: install desktop selesai; menjalankan KasmVNC");
      startDesktop();
    } else {
      console.error(
        `XFCE: install desktop gagal (code=${code}, signal=${signal}); /xfce tetap tidak tersedia, kunjungi lagi untuk mencoba ulang`,
      );
    }
  });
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
    xray: xrayStatus(),
    routes: routeList(),
  });
});

registerRoute("GET", "/api/routes", (_req, res) => {
  sendJson(res, 200, {
    routes: routeList(),
    dynamic: dynamicDefs,
    management: {
      add: "POST /api/routes (Basic Auth) body: {method, pattern, action:{type: json|text|redirect|proxy, ...}}",
      remove: "DELETE /api/routes/by-id/:id (Basic Auth)",
    },
  });
});

// Tambah rute dinamis saat runtime — tak terbatas, tanpa rebuild/restart, persisten di data/dynamic-routes.json.
registerRoute("POST", "/api/routes", async (req, res) => {
  if (!requirePassword(req, res)) return;
  try {
    const def = validateDynamicRoute(await readJsonBody(req));
    registerDynamicRoute(def);
    saveDynamicRoutes();
    sendJson(res, 201, { added: def, routes: routeList() });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

registerRoute("DELETE", "/api/routes/by-id/:id", (req, res, params) => {
  if (!requirePassword(req, res)) return;
  if (unregisterDynamicRoute(params.id)) {
    sendJson(res, 200, { removed: params.id, dynamic: dynamicDefs });
  } else {
    sendJson(res, 404, { error: `rute dinamis '${params.id}' tidak ditemukan` });
  }
});

registerRoute("GET", "/api/db/status", (_req, res) => {
  sendJson(res, 200, dbStatus());
});

// --- Xray ---
// HTTP GET displays the VLESS URI; WebSocket upgrades on this path still go to Xray.
registerRoute("GET", "/xray", (req, res) => {
  if (!requirePassword(req, res, xrayPagePassword)) return;
  const share = xrayShareLink(req);
  if (typeof share.link !== "string") {
    sendJson(res, 503, share);
    return;
  }
  res.writeHead(200, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(`${share.link}\n`);
});

registerRoute("GET", "/api/xray/status", (_req, res) => {
  sendJson(res, 200, xrayStatus());
});

// Status desktop (tanpa secret): dipakai halaman "sedang diinstall" di /xfce untuk polling.
registerRoute("GET", "/api/xfce/status", (_req, res) => {
  sendJson(res, 200, xfceStatus());
});

// Share-link VLESS untuk NekoBox. Mengandung UUID (secret) -> wajib Basic Auth.
registerRoute("GET", "/api/xray/share", (req, res) => {
  if (!requirePassword(req, res)) return;
  const derived = publicHostForRequest(req);
  sendJson(res, 200, { publicHost: derived.host || null, publicPort: derived.port, tls: derived.tls, ...xrayShareLink(req) });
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
let xrayRunning = false;
// Backoff respawn Xray: mulai 2 detik, digandakan tiap crash beruntun
// sampai maksimum 30 detik; direset begitu satu proses bertahan >60s.
let xrayRestartDelayMs = 2000;
let xfce: ChildProcess | undefined;
let xfceRunning = false;
let desktopInstalling = false;
let desktopStarting = false;
let server: http.Server;
let stopping = false;

function killChild(child: ChildProcess | undefined, signal: NodeJS.Signals): void {
  if (!child || child.pid === undefined) return;
  try {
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
  console.log(`XRAY: VLESS-${xrayTransport.toUpperCase()} 127.0.0.1:${xrayPort}${xrayWsPath} blockPrivate=${xrayBlockPrivate} (uuid ${uuid.slice(0, 8)}..., detail di ${xrayConfigPath})`);
  xray.once("error", (error) => {
    xrayRunning = false;
    console.error(`XRAY: gagal start: ${error.message}`);
  });
  xray.once("exit", (code, signal) => {
    xrayRunning = false;
    if (stopping) return;
    const delay = xrayRestartDelayMs;
    xrayRestartDelayMs = Math.min(xrayRestartDelayMs * 2, 30000);
    console.error(
      `XRAY: proses keluar (code=${code}, signal=${signal}). Restart dalam ${delay} ms (backoff, maks 30000 ms)...`,
    );
    setTimeout(startXray, delay);
  });
  // Proses yang bertahan >60s dianggap sehat: kembalikan backoff ke awal.
  setTimeout(() => {
    if (xrayRunning) xrayRestartDelayMs = 2000;
  }, 60000).unref();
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
  const xrayProxy = makeProxy(`http://127.0.0.1:${xrayPort}`, "Xray");
  const xfceProxy = makeProxy(`http://127.0.0.1:${kasmPort}`, "XFCE/KasmVNC");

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

    // Mode XHTTP: stream HTTP Xray di path yang sama diteruskan apa adanya
    // (bukan upgrade WebSocket, dan bukan halaman share-link).
    if (xrayTransport === "xhttp" && pathname === xrayWsPath) {
      xrayProxy.web(request, response);
      return;
    }

    // --- Desktop XFCE/KasmVNC di /xfce ---
    // Aset web KasmVNC relatif ("./assets/..."), jadi cukup strip prefix /xfce.
    // WebSocket-nya memakai path absolut /websockify di origin root; itu
    // ditangani khusus di handler "upgrade" di bawah.
    // Pertama kali diakses (stack belum terinstall): picu install malas
    // sekali jalan dan jawab 503 — JANGAN proxy, desktop-nya belum ada.
    if (pathname === xfcePath || pathname.startsWith(`${xfcePath}/`)) {
      if (!requirePassword(request, response)) return;
      if (!xfceEnabled) {
        response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        response.end("Desktop dinonaktifkan (SELFINSTALL_DESKTOP=0).\n");
        return;
      }
      if (!desktopInstalled()) {
        triggerDesktopInstall();
        response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        response.end(
          "Desktop XFCE sedang diinstall otomatis (XFCE + KasmVNC + Chrome + Playwright).\n" +
            "Proses ini bisa beberapa menit dan hanya sekali per instance. Pantau /api/xfce/status lalu muat ulang /xfce.\n",
        );
        return;
      }
      if (!xfceRunning) startDesktop();
      if (pathname === xfcePath) {
        response.writeHead(302, { location: `${xfcePath}/${rawSearch}` });
        response.end();
        return;
      }
      request.url = pathname.slice(xfcePath.length) + rawSearch;
      xfceProxy.web(request, response);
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
    // WebSocket KasmVNC selalu ke /websockify di root origin (path bawaan UI-nya).
    // Di level gateway jalur ini tidak membawa Basic Auth (browser tidak
    // mengirim header Authorization khusus untuk WebSocket) — perlindungannya
    // adalah login KasmVNC itu sendiri, yang passwordnya sama dengan
    // OPENCODE_PASSWORD (dibuat ensureDesktopPassword).
    if (pathname === "/websockify") {
      if (!xfceEnabled || !desktopInstalled()) {
        socket.destroy();
        return;
      }
      xfceProxy.ws(request, socket, head);
      return;
    }
    if (pathname === xfcePath || pathname.startsWith(`${xfcePath}/`)) {
      if (!xfceEnabled || !desktopInstalled()) {
        socket.destroy();
        return;
      }
      request.url = pathname.slice(xfcePath.length) + rawSearch || "/";
      xfceProxy.ws(request, socket, head);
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
  // Mode boot: stack desktop sudah diinstall entrypoint (SELFINSTALL_DESKTOP=1),
  // langsung nyalakan. Mode auto: start malas lewat rute /xfce.
  if (desktopMode === "1") startDesktop();

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  main();
}

export { routes, dynamicRoutes, dynamicDefs, opencodeBinary, dbPath, xrayStatus, xfceStatus };
// readJsonBody tersedia untuk rute POST baru yang ditambahkan di file ini.
export { readJsonBody, sendJson };
