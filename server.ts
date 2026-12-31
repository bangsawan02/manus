"use strict";

/**
 * opencweb-gateway — server.ts
 * ------------------------------
 * Gateway di depan OpenCode Web (upstream, port internal):
 *   - Rute custom di file ini dicocokkan LEBIH DULU.
 *   - /      -> halaman status self-install (ready/belum), BUKAN OpenCode
 *   - /oc    -> OpenCode Web UI (strip prefix /oc, lalu proxy ke upstream)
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
import * as https from "node:https";
import * as net from "node:net";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import type { Duplex } from "node:stream";
import httpProxy from "http-proxy";

// ---------------------------------------------------------------------------
// Konfigurasi (environment)
// ---------------------------------------------------------------------------

const isProduction = process.env.NODE_ENV === "production";
const password =
  process.env.OPENCODE_PASSWORD || (isProduction ? "" : "opencode-preview-only");
const xrayPagePassword = password;
if (!password) {
  console.error(
    "OPENCODE_PASSWORD is required in production; refusing to start without authentication.",
  );
  process.exit(1);
}

// __dirname ada di <project>/dist setelah `npm run build`.
const projectRoot = path.basename(__dirname) === "dist" ? path.dirname(__dirname) : __dirname;

const publicPort = validPort(process.env.PORT, 3000);
const upstreamPort = 4096;
const workspace = isProduction ? "/workspace" : "/tmp/opencode-workspace";

// DB + konfigurasi OpenCode tinggal di workspace project, bukan di $HOME:
//   data/opencode/opencode.db   <- OPENCODE_DATA_HOME/opencode/opencode.db
//   data/config/opencode/       <- OPENCODE_CONFIG_HOME/opencode/
const dataHome = isProduction ? "/workspace/data" : path.join(projectRoot, "data");
const configHome = path.join(dataHome, "config");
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

// --- Pengaturan runtime (diubah dari homepage "/" setelah publish) ---
// Nilai di data/settings.json MENANG atas env. Tanpa file ini, perilaku
// persis seperti sebelumnya (semua dari env/default kode) — jadi publish
// cukup sediakan OPENCODE_PASSWORD (+ NODE_ENV), sisanya bisa diatur
// belakangan dari homepage.
interface GatewaySettings {
  cdpMode: string;
  cdpMaxSessions: number;
  cdpKeepAliveDefaultMs: number;
  cdpMaxKeepAliveMs: number;
  xrayEnabled: boolean;
  xrayTransport: string;
  xrayBlockPrivate: boolean;
  sshEnabled: boolean;
  sshPort: number;
}

// (Tidak ada file settings.json: nilai runtime hardcoded, lihat loadGatewaySettings.)

// Nilai runtime SENGAJA hardcoded (bukan dari file/env): di publish dengan
// cold restart, filesystem ephemeral membuat settings.json yang diubah dari
// homepage tidak selamat, dan env platform berbayar per variabel. Satu-
// satunya env yang tersisa: OPENCODE_PASSWORD (login gate + semua auth,
// sudah di-set platform) dan PORT (dari platform). Ubah perilaku cukup
// edit konstanta ini lalu rebuild/publish ulang.
function loadGatewaySettings(): GatewaySettings {
  return {
    cdpMode: "auto",
    cdpMaxSessions: 4,
    cdpKeepAliveDefaultMs: 0,
    cdpMaxKeepAliveMs: 3600000,
    xrayEnabled: true,
    xrayTransport: "ws",
    xrayBlockPrivate: true,
    sshEnabled: true,
    sshPort: 2223,
  };
}

let gatewaySettings: GatewaySettings = loadGatewaySettings();

// --- Xray VLESS WebSocket (untuk NekoBox dll) ---
let xrayEnabled = gatewaySettings.xrayEnabled;
const xrayPort = 10000;
const xrayWsPath = "/xray";
// Transport: "ws" (default, kompatibel luas) atau "xhttp" (transport baru Xray).
let xrayTransport = gatewaySettings.xrayTransport;
// Blokir tujuan IP privat dari outbound Xray (anti-SSRF lewat proxy sendiri).
let xrayBlockPrivate = gatewaySettings.xrayBlockPrivate;
const xrayDir = path.join(dataHome, "xray");
const xrayConfigPath = path.join(xrayDir, "config.json");
const xrayUuidFile = path.join(xrayDir, "uuid");
fs.mkdirSync(xrayDir, { recursive: true });

const ocPath = "/oc";

// Untuk share-link NekoBox: host publik tempat gateway ini bisa dijangkau.
// Boleh dikosongkan — saat request masuk (mis. setelah publish di Manus yang
// domainnya baru diketahui sesudahnya), host diturunkan dari header request.
const envPublicHost = "";
const xrayPublicPort = 443;
const publicTls = true;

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
  const envPortSet = false;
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
const DYNAMIC_RESERVED_EXACT = new Set(["/", "/oc", "/cdp", "/ssh", "/xray", "/readyz", "/healthz", "/login", "/logout", "/api/routes"]);
const DYNAMIC_RESERVED_PREFIXES = ["/oc/", "/cdp/", "/ssh/", "/api/routes/"];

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
  if (
    DYNAMIC_RESERVED_EXACT.has(pattern) ||
    DYNAMIC_RESERVED_PREFIXES.some((p) => pattern.startsWith(p))
  ) {
    throw new Error("pattern bentrok dengan rute bawaan gateway (/, /oc, /cdp, /xray, /api/routes, /readyz, /healthz, /login, /logout) dan tidak boleh didaftarkan dinamis");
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

const SESSION_COOKIE = "ocgw_session";
const sessionStatePath = path.join(dataHome, "session-state.json");

let sessionSecret = "";
let sessionEpoch = 1;
try {
  const raw = JSON.parse(fs.readFileSync(sessionStatePath, "utf8")) as Record<string, unknown>;
  if (typeof raw.secret === "string" && raw.secret.length >= 32) sessionSecret = raw.secret;
  if (Number.isInteger(raw.epoch) && Number(raw.epoch) >= 1) sessionEpoch = Number(raw.epoch);
} catch {
  // file belum ada: buat secret baru di bawah
}
if (!sessionSecret) sessionSecret = crypto.randomBytes(32).toString("hex");

function saveSessionState(): void {
  fs.writeFileSync(sessionStatePath, JSON.stringify({ secret: sessionSecret, epoch: sessionEpoch }) + "\n", {
    mode: 0o600,
  });
}
saveSessionState();

function sessionToken(): string {
  return crypto.createHmac("sha256", sessionSecret).update(`opencweb-gateway-session:v${sessionEpoch}`).digest("hex");
}

function hasGatewaySession(req: http.IncomingMessage): boolean {
  const cookie = req.headers.cookie || "";
  for (const part of cookie.split(";")) {
    const kv = part.trim().split("=");
    if (kv[0] === SESSION_COOKIE) {
      return tokenValueMatches(kv.slice(1).join("="), sessionToken());
    }
  }
  return false;
}

function passwordMatches(req: http.IncomingMessage, expectedPassword = password): boolean {
  if (expectedPassword === password && hasGatewaySession(req)) return true;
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
// Proxy keluar OpenCode -> VLESS eksternal (toggle dari homepage "/")
// URI VLESS disimpan di data/proxy/config.json (0600). Bila enabled,
// gateway menjalankan xray client lokal (inbound mixed di
// 127.0.0.1:VLESS_PROXY_PORT, outbound VLESS ke server eksternal) lalu
// me-restart OpenCode dengan HTTP_PROXY/HTTPS_PROXY menunjuk ke sana,
// jadi request OpenCode keluar lewat proxy tersebut. URI adalah secret:
// hanya diterima lewat POST terautentikasi; status hanya menampilkan
// host:port target.
// ---------------------------------------------------------------------------

// Port inbound sidecar dibaca dari proxyState.port (data/proxy/config.json).
const proxyDir = path.join(dataHome, "proxy");
const proxyConfigPath = path.join(proxyDir, "config.json");
const proxyClientConfigPath = path.join(proxyDir, "xray-client.json");
fs.mkdirSync(proxyDir, { recursive: true });

interface ProxyState {
  uri: string;
  enabled: boolean;
  port: number;
}

function loadProxyState(): ProxyState {
  try {
    const raw = JSON.parse(fs.readFileSync(proxyConfigPath, "utf8")) as Record<string, unknown>;
    const rawPort = typeof raw.port === "number" ? raw.port : NaN;
    return {
      uri: typeof raw.uri === "string" ? raw.uri : "",
      enabled: raw.enabled === true,
      port: Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 10808,
    };
  } catch {
    return { uri: "", enabled: false, port: 10808 };
  }
}

let proxyState: ProxyState = loadProxyState();
let proxyClientPort = proxyState.port;
let proxySidecar: ChildProcess | undefined;
let proxySidecarRunning = false;
let proxySidecarError: string | null = null;
let proxyRestartDelayMs = 2000;

function saveProxyState(): void {
  fs.writeFileSync(proxyConfigPath, JSON.stringify(proxyState, null, 2) + "\n", { mode: 0o600 });
}

function parseVlessUri(uri: string): { uuid: string; host: string; port: number; params: URLSearchParams } | null {
  try {
    const u = new URL(uri);
    if (u.protocol !== "vless:" || !UUID_RE.test(u.username) || !u.hostname) return null;
    const port = u.port ? Number(u.port) : 443;
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { uuid: u.username.toLowerCase(), host: u.hostname, port, params: u.searchParams };
  } catch {
    return null;
  }
}

function proxyTargetLabel(): string | null {
  const p = parseVlessUri(proxyState.uri);
  return p ? `${p.host}:${p.port}` : null;
}

function proxyStatus(): Record<string, unknown> {
  const configured = !!proxyState.uri;
  return {
    enabled: proxyState.enabled && configured,
    desiredEnabled: proxyState.enabled,
    configured,
    target: proxyTargetLabel(),
    sidecarRunning: proxySidecarRunning,
    sidecarError: proxySidecarError,
    sidecarPort: proxyClientPort,
    opencodeViaProxy: proxyState.enabled && configured,
  };
}

function safeDecode(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

function buildProxyClientConfig(uri: string): boolean {
  const p = parseVlessUri(uri);
  if (!p) return false;
  const type = (p.params.get("type") || "tcp").toLowerCase();
  const security = (p.params.get("security") || "none").toLowerCase();
  const wsHost = p.params.get("host") || p.params.get("sni") || p.host;
  const streamSettings: Record<string, unknown> = { network: type };
  if (type === "ws") {
    streamSettings.wsSettings = {
      path: safeDecode(p.params.get("path") || "/"),
      host: wsHost,
    };
  } else if (type === "xhttp") {
    const xhttpSettings: Record<string, unknown> = {
      path: safeDecode(p.params.get("path") || "/"),
      host: p.params.get("host") || "",
    };
    const mode = p.params.get("mode");
    if (mode) xhttpSettings.mode = mode;
    streamSettings.xhttpSettings = xhttpSettings;
  } else if (type === "grpc") {
    streamSettings.grpcSettings = { serviceName: safeDecode(p.params.get("path") || "").replace(/^\//, "") };
  }
  const fp = p.params.get("fp") || "";
  if (security === "tls") {
    streamSettings.security = "tls";
    const tlsSettings: Record<string, unknown> = {
      serverName: p.params.get("sni") || wsHost,
      allowInsecure: false,
    };
    if (fp && fp !== "none") tlsSettings.fingerprint = fp;
    streamSettings.tlsSettings = tlsSettings;
  } else if (security === "reality") {
    streamSettings.security = "reality";
    streamSettings.realitySettings = {
      serverName: p.params.get("sni") || wsHost,
      fingerprint: fp || "chrome",
      publicKey: p.params.get("pbk") || "",
      shortId: p.params.get("sid") || "",
    };
  }
  // Xray-core 26.x: outbound VLESS memakai settings flat satu-user
  // (address/port/id/encryption/flow); `vnext` dan array `users` sudah dihapus.
  const outSettings: Record<string, unknown> = {
    address: p.host,
    port: p.port,
    id: p.uuid,
    encryption: p.params.get("encryption") || "none",
  };
  const flow = p.params.get("flow");
  if (flow) outSettings.flow = flow;
  const config = {
    log: { loglevel: "warning" },
    inbounds: [
      {
        tag: "proxy-in",
        listen: "127.0.0.1",
        port: proxyClientPort,
        protocol: "mixed",
        settings: { udp: false },
      },
    ],
    outbounds: [
      {
        tag: "proxy-out",
        protocol: "vless",
        settings: outSettings,
        streamSettings,
      },
      { tag: "direct", protocol: "freedom" },
    ],
  };
  fs.writeFileSync(proxyClientConfigPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
  return true;
}

function startProxySidecar(): void {
  if (!proxyState.enabled || !proxyState.uri || proxySidecarRunning) return;
  const bin = xrayBinary();
  if (!fs.existsSync(bin)) {
    proxySidecarError = `binary xray tidak ditemukan di ${bin}`;
    console.error(`PROXY: ${proxySidecarError}; proxy keluar nonaktif`);
    return;
  }
  if (!buildProxyClientConfig(proxyState.uri)) {
    proxySidecarError = "URI VLESS tidak valid";
    console.error("PROXY: URI VLESS tidak valid; proxy keluar nonaktif");
    return;
  }
  proxySidecar = spawn(bin, ["run", "-config", proxyClientConfigPath], {
    detached: true,
    stdio: ["ignore", "inherit", "inherit"],
  });
  const self = proxySidecar;
  proxySidecarRunning = true;
  proxySidecarError = null;
  console.log(`PROXY: xray client mixed 127.0.0.1:${proxyClientPort} -> ${proxyTargetLabel()} (OpenCode lewat proxy)`);
  setTimeout(() => {
    if (proxySidecar === self && proxySidecarRunning) proxyRestartDelayMs = 2000;
  }, 60000).unref();
  self.once("error", (error) => {
    if (proxySidecar !== self) return;
    proxySidecarRunning = false;
    proxySidecarError = error.message;
    console.error(`PROXY: sidecar gagal start: ${error.message}`);
  });
  self.once("exit", (code, signal) => {
    if (proxySidecar !== self) return; // sudah digantikan sidecar baru (apply berurutan)
    proxySidecarRunning = false;
    if (stopping || !proxyState.enabled || !proxyState.uri) return;
    proxySidecarError = `sidecar keluar (code=${code}, signal=${signal})`;
    const waitMs = proxyRestartDelayMs;
    proxyRestartDelayMs = Math.min(proxyRestartDelayMs * 2, 30000);
    console.error(`PROXY: sidecar keluar (code=${code}, signal=${signal}); restart dalam ${waitMs} ms (backoff, maks 30000 ms)...`);
    setTimeout(() => startProxySidecar(), waitMs).unref();
  });
}

function stopProxySidecar(): void {
  if (proxySidecar) {
    killChild(proxySidecar, "SIGTERM");
    proxySidecar = undefined;
  }
  proxySidecarRunning = false;
  proxySidecarError = null;
}

// ---------------------------------------------------------------------------
// NVIDIA NIM untuk OpenCode (token diisi dari homepage, bukan env publish)
// Token disimpan di data/nvidia/config.json (0600). Gateway menulis
// provider "nvidia" ke config OpenCode (merge — isi config lain tidak
// disentuh) dan menyuntikkan NVIDIA_API_KEY ke env proses OpenCode saat
// restart. Token sendiri tidak pernah keluar lewat status (hanya prefix
// ter-masking). Fallback env NVIDIA_API_KEY tetap dihormati bila file
// config belum ada.
// ---------------------------------------------------------------------------

const nvidiaDir = path.join(dataHome, "nvidia");
const nvidiaConfigPath = path.join(nvidiaDir, "config.json");
const opencodeConfigPath = path.join(configHome, "opencode", "opencode.json");
fs.mkdirSync(nvidiaDir, { recursive: true });

interface NvidiaState {
  apiKey: string;
  model: string;
}

const DEFAULT_NVIDIA_MODEL = "meta/llama-3.3-70b-instruct";

function loadNvidiaState(): NvidiaState {
  try {
    const raw = JSON.parse(fs.readFileSync(nvidiaConfigPath, "utf8")) as Record<string, unknown>;
    return {
      apiKey: typeof raw.apiKey === "string" ? raw.apiKey : "",
      model: typeof raw.model === "string" && raw.model ? raw.model : DEFAULT_NVIDIA_MODEL,
    };
  } catch {
    return { apiKey: "", model: DEFAULT_NVIDIA_MODEL };
  }
}

let nvidiaState: NvidiaState = loadNvidiaState();

function effectiveNvidiaApiKey(): string {
  return nvidiaState.apiKey || (process.env.NVIDIA_API_KEY || "").trim();
}

function saveNvidiaState(): void {
  fs.writeFileSync(nvidiaConfigPath, JSON.stringify(nvidiaState, null, 2) + "\n", { mode: 0o600 });
}

function maskedNvidiaKey(): string | null {
  const k = effectiveNvidiaApiKey();
  if (!k) return null;
  return k.length > 10 ? `${k.slice(0, 6)}…${k.slice(-4)}` : "••••";
}

function nvidiaStatus(): Record<string, unknown> {
  return {
    configured: !!effectiveNvidiaApiKey(),
    maskedKey: maskedNvidiaKey(),
    model: nvidiaState.model,
    baseURL: "https://integrate.api.nvidia.com/v1",
  };
}

function writeOpencodeNvidiaConfig(setDefaultModel: boolean): void {
  if (!effectiveNvidiaApiKey()) return;
  let cfg: Record<string, unknown> = {};
  try {
    cfg = JSON.parse(fs.readFileSync(opencodeConfigPath, "utf8")) as Record<string, unknown>;
  } catch {
    cfg = {};
  }
  const provider =
    typeof cfg.provider === "object" && cfg.provider !== null && !Array.isArray(cfg.provider)
      ? (cfg.provider as Record<string, unknown>)
      : ({} as Record<string, unknown>);
  const existingNvidia = provider.nvidia as Record<string, unknown> | undefined;
  const existingModels =
    typeof existingNvidia?.models === "object" && existingNvidia?.models !== null && !Array.isArray(existingNvidia.models)
      ? (existingNvidia.models as Record<string, unknown>)
      : {};
  provider.nvidia = {
    npm: "@ai-sdk/openai-compatible",
    name: "NVIDIA NIM",
    options: {
      baseURL: "https://integrate.api.nvidia.com/v1",
      apiKey: "{env:NVIDIA_API_KEY}",
    },
    models: {
      ...existingModels,
      [nvidiaState.model]: { name: nvidiaState.model },
    },
  };
  cfg.provider = provider;
  if (setDefaultModel) cfg.model = `nvidia/${nvidiaState.model}`;
  fs.mkdirSync(path.dirname(opencodeConfigPath), { recursive: true });
  fs.writeFileSync(opencodeConfigPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

function removeOpencodeNvidiaConfig(): void {
  try {
    const cfg = JSON.parse(fs.readFileSync(opencodeConfigPath, "utf8")) as Record<string, unknown>;
    const provider = cfg.provider as Record<string, unknown> | undefined;
    if (provider && typeof provider === "object") {
      delete provider.nvidia;
      if (Object.keys(provider).length === 0) delete cfg.provider;
    }
    if (typeof cfg.model === "string" && cfg.model.startsWith("nvidia/")) delete cfg.model;
    fs.writeFileSync(opencodeConfigPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  } catch {
    // belum ada config file: tidak ada yang perlu dibersihkan
  }
}

// ---------------------------------------------------------------------------
// Backup/restore database OpenCode ke GitHub (repo ini, branch backup)
// Token dari env GH_TOKEN yang sudah diset di platform publish. Snapshot
// diambil konsisten via `sqlite3 .backup` (fallback: checkpoint node:sqlite
// lalu copy file; terakhir file-copy apa adanya dengan warning). Restore
// mengganti file DB saat OpenCode berhenti, salinan lokal sebelum restore
// disimpan di data/backups/pre-restore-<ts>/.
// ---------------------------------------------------------------------------

const backupDir = path.join(dataHome, "backups");
const backupRecordPath = path.join(backupDir, "last-backup.json");
fs.mkdirSync(backupDir, { recursive: true });
const BACKUP_REPO = (process.env.BACKUP_REPO || "bangsawan02/manus").trim() || "bangsawan02/manus";
const BACKUP_BRANCH = (process.env.BACKUP_BRANCH || "backup").trim() || "backup";
const BACKUP_PATH =
  (process.env.BACKUP_PATH || "backups/opencode.db.gz").trim().replace(/^\//, "") || "backups/opencode.db.gz";

let dbOpInFlight = false;

function dbBackupStatus(): Record<string, unknown> {
  let last: unknown = null;
  try {
    last = JSON.parse(fs.readFileSync(backupRecordPath, "utf8")) as unknown;
  } catch {
    last = null;
  }
  return {
    ghTokenConfigured: !!(process.env.GH_TOKEN || "").trim(),
    repo: BACKUP_REPO,
    branch: BACKUP_BRANCH,
    path: BACKUP_PATH,
    dbExists: fs.existsSync(dbPath),
    lastBackup: last,
  };
}

function dbErr(message: string, status: number): Error & { dbStatus: number } {
  return Object.assign(new Error(message), { dbStatus: status });
}

function ghRequest(
  method: string,
  apiPath: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const token = (process.env.GH_TOKEN || "").trim();
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = https.request(
      {
        hostname: "api.github.com",
        path: apiPath,
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "opencweb-gateway",
          ...(data ? { "Content-Type": "application/json", "Content-Length": String(data.length) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.once("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
          } catch {
            json = {};
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.once("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function ensureBackupBranch(): Promise<void> {
  const ref = await ghRequest("GET", `/repos/${BACKUP_REPO}/git/ref/heads/${BACKUP_BRANCH}`);
  if (ref.status === 200) return;
  if (ref.status !== 404) {
    throw dbErr(`GitHub GET ref branch backup HTTP ${ref.status}: ${String(ref.json.message || "").slice(0, 200)}`, 502);
  }
  const mainRef = await ghRequest("GET", `/repos/${BACKUP_REPO}/git/ref/heads/main`);
  if (mainRef.status !== 200) {
    throw dbErr(`GitHub GET ref main HTTP ${mainRef.status}: ${String(mainRef.json.message || "").slice(0, 200)}`, 502);
  }
  const sha = (mainRef.json.object as Record<string, unknown> | undefined)?.sha;
  if (typeof sha !== "string" || !sha) throw dbErr("sha branch main tidak ditemukan di GitHub", 502);
  const created = await ghRequest("POST", `/repos/${BACKUP_REPO}/git/refs`, {
    ref: `refs/heads/${BACKUP_BRANCH}`,
    sha,
  });
  if (created.status !== 200 && created.status !== 201) {
    throw dbErr(`GitHub buat branch backup HTTP ${created.status}: ${String(created.json.message || "").slice(0, 200)}`, 502);
  }
}

async function snapshotDb(destPath: string): Promise<{ method: string; warning?: string }> {
  const viaCli = await new Promise<boolean>((resolve) => {
    const child = spawn("sqlite3", [dbPath, `.backup '${destPath}'`], { stdio: ["ignore", "ignore", "pipe"] });
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0 && fs.existsSync(destPath) && fs.statSync(destPath).size > 0));
  });
  if (viaCli) return { method: "sqlite3" };
  try {
    // @ts-ignore -- node:sqlite eksperimental; types boleh tidak ada di @types/node versi ini
    const sqliteMod = (await import("node:sqlite")) as unknown as {
      DatabaseSync?: new (p: string) => { exec: (sql: string) => void; close: () => void };
    };
    if (sqliteMod?.DatabaseSync) {
      const db = new sqliteMod.DatabaseSync(dbPath);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        db.close();
      }
      fs.copyFileSync(dbPath, destPath);
      return { method: "node-sqlite-checkpoint" };
    }
  } catch {
    // lanjut fallback file-copy
  }
  fs.copyFileSync(dbPath, destPath);
  return {
    method: "file-copy",
    warning: "sqlite3 CLI dan node:sqlite tidak tersedia; snapshot file-copy .db saja (transaksi di WAL terakhir mungkin hilang)",
  };
}

async function backupDb(): Promise<Record<string, unknown>> {
  if (!(process.env.GH_TOKEN || "").trim()) {
    throw dbErr("GH_TOKEN belum diset di env platform", 503);
  }
  if (!fs.existsSync(dbPath)) {
    throw dbErr(`DB tidak ditemukan di ${dbPath}`, 503);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const tmpDb = path.join(backupDir, `snapshot-${stamp}.db`);
  const snap = await snapshotDb(tmpDb);
  const raw = fs.readFileSync(tmpDb);
  try {
    fs.rmSync(tmpDb, { force: true });
  } catch {
    // abaikan
  }
  const gz = zlib.gzipSync(raw);
  await ensureBackupBranch();
  const apiPath = `/repos/${BACKUP_REPO}/contents/${BACKUP_PATH}`;
  let sha: string | undefined;
  const existing = await ghRequest("GET", `${apiPath}?ref=${encodeURIComponent(BACKUP_BRANCH)}`);
  if (existing.status === 200) {
    sha = typeof existing.json.sha === "string" ? existing.json.sha : undefined;
  } else if (existing.status !== 404) {
    throw dbErr(`GitHub GET konten backup HTTP ${existing.status}: ${String(existing.json.message || "").slice(0, 200)}`, 502);
  }
  const put = await ghRequest("PUT", apiPath, {
    message: `backup opencode db ${new Date().toISOString()}`,
    content: gz.toString("base64"),
    branch: BACKUP_BRANCH,
    ...(sha ? { sha } : {}),
  });
  if (put.status !== 200 && put.status !== 201) {
    throw dbErr(`GitHub PUT konten backup HTTP ${put.status}: ${String(put.json.message || "").slice(0, 300)}`, 502);
  }
  const rec: Record<string, unknown> = {
    at: new Date().toISOString(),
    repo: BACKUP_REPO,
    branch: BACKUP_BRANCH,
    path: BACKUP_PATH,
    sizeBytes: raw.length,
    gzBytes: gz.length,
    method: snap.method,
    ...(snap.warning ? { warning: snap.warning } : {}),
    commitSha: ((put.json.commit as Record<string, unknown> | undefined)?.sha as string | undefined) || null,
  };
  fs.writeFileSync(backupRecordPath, JSON.stringify(rec, null, 2) + "\n", { mode: 0o600 });
  return rec;
}

async function restoreDb(): Promise<Record<string, unknown>> {
  if (!(process.env.GH_TOKEN || "").trim()) {
    throw dbErr("GH_TOKEN belum diset di env platform", 503);
  }
  const res = await ghRequest(
    "GET",
    `/repos/${BACKUP_REPO}/contents/${BACKUP_PATH}?ref=${encodeURIComponent(BACKUP_BRANCH)}`,
  );
  if (res.status === 404) {
    throw dbErr(`Backup belum ada di ${BACKUP_REPO}@${BACKUP_BRANCH}:${BACKUP_PATH}`, 404);
  }
  if (res.status !== 200) {
    throw dbErr(`GitHub GET konten backup HTTP ${res.status}: ${String(res.json.message || "").slice(0, 200)}`, 502);
  }
  const b64 = String(res.json.content || "").replace(/\n/g, "");
  let raw: Buffer;
  try {
    raw = zlib.gunzipSync(Buffer.from(b64, "base64"));
  } catch {
    throw dbErr("Isi backup rusak (gunzip gagal)", 502);
  }
  if (raw.length < 16 || !raw.subarray(0, 16).toString("utf8").startsWith("SQLite format 3")) {
    throw dbErr("Isi backup bukan database SQLite yang valid", 502);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const preDir = path.join(backupDir, `pre-restore-${stamp}`);
  fs.mkdirSync(preDir, { recursive: true });
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = dbPath + suffix;
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(preDir, path.basename(src)));
  }
  await stopOpencode();
  const tmpPath = path.join(backupDir, `restore-${stamp}.db`);
  fs.writeFileSync(tmpPath, raw, { mode: 0o600 });
  fs.renameSync(tmpPath, dbPath);
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  startOpencode();
  return {
    restoredAt: new Date().toISOString(),
    sizeBytes: raw.length,
    preRestoreDir: preDir,
    repo: BACKUP_REPO,
    branch: BACKUP_BRANCH,
    path: BACKUP_PATH,
  };
}

function dbOpErrorStatus(err: unknown): number {
  const s = (err as { dbStatus?: unknown }).dbStatus;
  return typeof s === "number" && s >= 400 && s < 600 ? s : 502;
}

// ---------------------------------------------------------------------------
// CDP (Chrome DevTools Protocol) di /cdp — mesinnya Moli single-binary
// (lexmount/moli, kompatibel CDP seperti Chromium), diinstall runtime
// oleh scripts/install-cdp.sh (tidak di-bake ke image, dan bukan bagian
// boot: gateway sudah siap sebelum install ini jalan).
// Mode SELFINSTALL_CDP: "1" = install saat
// boot (entrypoint.sh), "auto" (default) = install malas saat
// /cdp pertama diakses, "0" = nonaktif total. Satu proses moli per
// koneksi WS (seperti browser-run-cdp upstream), proxy frame transparan.
// ---------------------------------------------------------------------------

const cdpPath = "/cdp";
let cdpMode = gatewaySettings.cdpMode;
let cdpEnabled = cdpMode !== "0";
const cdpHome = path.join(dataHome, "cdp");
let cdpMaxSessions = gatewaySettings.cdpMaxSessions;
let cdpKeepAliveDefaultMs = gatewaySettings.cdpKeepAliveDefaultMs;
let cdpMaxKeepAliveMs = gatewaySettings.cdpMaxKeepAliveMs;

let cdpInstalling = false;
let cdpInstallError: string | null = null;
const cdpSessions = new Map<string, { child: ChildProcess | undefined; createdAt: string; keepAliveMs: number }>();
const cdpReservedPorts = new Set<number>();

function cdpBinary(): string {
  const candidates = [
    path.join(cdpHome, "bin", "moli"),
    path.join(projectRoot, "node_modules", ".bin", "moli"),
    path.join(process.env.HOME || "/root", ".local", "bin", "moli"),
    "/usr/local/bin/moli",
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) ?? candidates[0];
}

function cdpInstalled(): boolean {
  // Marker ditulis install-cdp.sh hanya setelah binary terbukti bisa
  // dijalankan; file binary saja tidak cukup (mis. gagal load libfontconfig).
  return fs.existsSync(path.join(cdpHome, ".installed")) && fs.existsSync(cdpBinary());
}

function cdpState(): string {
  if (!cdpEnabled) return "disabled";
  if (cdpInstalling) return "provisioning";
  if (cdpInstalled()) return "ready";
  return cdpInstallError ? "error" : "not_installed";
}

function cdpStatus(): Record<string, unknown> {
  return {
    enabled: cdpEnabled,
    mode: cdpMode,
    state: cdpState(),
    installed: cdpInstalled(),
    installing: cdpInstalling,
    activeSessions: cdpSessions.size,
    maxSessions: cdpMaxSessions,
    binary: cdpBinary(),
    binaryExists: cdpInstalled(),
    home: cdpHome,
    keepAliveDefaultMs: cdpKeepAliveDefaultMs,
    keepAliveMaxMs: cdpMaxKeepAliveMs,
    installError: cdpInstallError,
  };
}

function triggerCdpInstall(): void {
  if (cdpInstalling || !cdpEnabled) return;
  const script = path.join(projectRoot, "scripts", "install-cdp.sh");
  if (!fs.existsSync(script)) {
    console.error(`CDP: scripts/install-cdp.sh tidak ditemukan di ${script}`);
    cdpInstallError = "install-cdp.sh tidak ditemukan";
    return;
  }
  cdpInstalling = true;
  cdpInstallError = null;
  console.log("CDP: menginstall engine Moli (pertama kali; bisa beberapa menit)...");
  const child = spawn("sh", [script], {
    cwd: projectRoot,
    env: { ...process.env, BROWSER_CDP_HOME: cdpHome },
    stdio: ["ignore", "inherit", "inherit"],
  });
  child.once("error", (error) => {
    cdpInstalling = false;
    cdpInstallError = error.message;
    console.error(`CDP: gagal menjalankan install-cdp.sh: ${error.message}`);
  });
  child.once("exit", (code, signal) => {
    cdpInstalling = false;
    if (code === 0 && cdpInstalled()) {
      console.log("CDP: engine Moli terpasang; endpoint /cdp/devtools/browser siap");
    } else {
      cdpInstallError = `install-cdp.sh keluar (code=${code}, signal=${signal})`;
      console.error(`CDP: ${cdpInstallError}; kunjungi lagi untuk mencoba ulang`);
    }
  });
}

function getFreePort(): Promise<number> {
  const attempt = (): Promise<number> =>
    new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.once("error", reject);
      srv.listen(0, "127.0.0.1", () => {
        const addr = srv.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        srv.close(() => {
          if (port > 0 && !cdpReservedPorts.has(port)) {
            cdpReservedPorts.add(port);
            resolve(port);
          } else {
            attempt().then(resolve, reject);
          }
        });
      });
    });
  return attempt();
}

function releaseCdpPort(port: number): void {
  if (port > 0) cdpReservedPorts.delete(port);
}

function waitMoliWs(port: number, child: ChildProcess): Promise<string> {
  const deadline = Date.now() + 20000;
  const attempt = (): Promise<string> =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null) {
        reject(new Error(`moli exited code=${child.exitCode}`));
        return;
      }
      const req = http.get(`http://127.0.0.1:${port}/json/version`, { timeout: 2000 }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.once("end", () => {
          try {
            const j = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { webSocketDebuggerUrl?: string };
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300 && j.webSocketDebuggerUrl) {
              resolve(j.webSocketDebuggerUrl);
              return;
            }
          } catch {
            // belum siap, coba lagi
          }
          retry();
        });
      });
      req.once("timeout", () => req.destroy(new Error("timeout")));
      req.once("error", () => retry());
      function retry(): void {
        if (Date.now() >= deadline) reject(new Error("moli serve timeout"));
        else setTimeout(() => attempt().then(resolve, reject), 200);
      }
    });
  return attempt();
}

function parseKeepAlive(raw: string | null): number {
  let keepAlive = cdpKeepAliveDefaultMs;
  if (raw !== null && raw !== "") {
    if (raw === "0" || raw === "unlimited" || raw === "infinite") {
      keepAlive = 0;
    } else {
      const requested = Number(raw);
      if (Number.isFinite(requested)) {
        if (requested <= 0) keepAlive = 0;
        else {
          const clamped = Math.max(Math.trunc(requested), 1000);
          keepAlive = cdpMaxKeepAliveMs > 0 ? Math.min(clamped, cdpMaxKeepAliveMs) : clamped;
        }
      }
    }
  }
  return keepAlive;
}

function tokenValueMatches(provided: string, expected: string): boolean {
  const a = Buffer.from(String(provided || ""));
  const b = Buffer.from(String(expected || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------
// SSH di /ssh — SSH-over-WebSocket ke dropbear loopback (127.0.0.1:sshPort).
//
// Host publik gateway hanya meneruskan HTTP/WebSocket, jadi klien SSH
// biasa (Termux) tidak bisa langsung TCP ke container. Jalurnya:
//   Termux: ssh -o ProxyCommand="websocat -b - 'wss://<host>/ssh?access_token=…'"
//           root@127.0.0.1 -p 2223
// websocat membungkus aliran byte SSH menjadi frame WebSocket; handler
// upgrade di bawah memvalidasi akses gateway (sama seperti CDP) lalu
// menjembatani frame <-> soket TCP ke dropbear. Akun SSH: root dengan
// password gateway (pemegang OPENCODE_PASSWORD memang root-equivalent di
// container root ini — lihat README "Root container").
// Tanpa root di Android, attach dari server ini hanya bisa ke proses
// se-uid/debuggable/Gadget — batas ptrace Android, bukan batas rute ini.
// ---------------------------------------------------------------------------
const sshPath = "/ssh";
let sshEnabled = gatewaySettings.sshEnabled;
const sshPort = gatewaySettings.sshPort;
const sshDir = path.join(dataHome, "ssh");
const sshHostKeyPath = path.join(sshDir, "dropbear_ed25519_host_key");
let sshChild: ChildProcess | undefined;
let sshState = "stopped"; // stopped | starting | running | unavailable | error | disabled
let sshRestartDelayMs = 2000;
let sshConnections = 0;

function sshBinaryPath(): string | null {
  const candidates = [
    "/usr/sbin/dropbear",
    "/usr/bin/dropbear",
    "/data/data/com.termux/files/usr/sbin/dropbear",
  ];
  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

function sshStatus(): Record<string, unknown> {
  return {
    enabled: sshEnabled,
    state: sshState,
    port: sshPort,
    binary: sshBinaryPath(),
    hostKeyExists: fs.existsSync(sshHostKeyPath),
    activeConnections: sshConnections,
  };
}

function ensureSshSetup(): boolean {
  try {
    fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  } catch {
    return false;
  }
  if (!fs.existsSync(sshHostKeyPath)) {
    const keygen =
      ["/usr/sbin/dropbearkey", "/usr/bin/dropbearkey"].find((c) => fs.existsSync(c)) ?? null;
    if (!keygen) return false;
    try {
      execFileSync(keygen, ["-t", "ed25519", "-f", sshHostKeyPath], { stdio: "ignore" });
    } catch (err) {
      console.error(`SSH: gagal membuat host key: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
    try {
      fs.chmodSync(sshHostKeyPath, 0o600);
    } catch {
      // abaikan
    }
  }
  // Password SSH root = password gateway. Hanya bila proses root (container
  // memang root); di luar itu biarkan apa adanya dan dropbear akan menolak
  // login password sampai user root diset manual.
  try {
    if (typeof process.getuid === "function" && process.getuid() === 0 && password) {
      execFileSync("chpasswd", { input: `root:${password}\n`, stdio: ["pipe", "ignore", "ignore"] });
    }
  } catch {
    // chpasswd tidak ada/gagal — login password mungkin tidak tersedia
  }
  return true;
}

function startSshDaemon(): void {
  if (!sshEnabled) {
    sshState = "disabled";
    return;
  }
  if (sshChild) return;
  const bin = sshBinaryPath();
  if (!bin || !ensureSshSetup()) {
    sshState = "unavailable";
    console.error("SSH: dropbear tidak tersedia di container (paket dropbear-bin belum terpasang) — rute /ssh menonaktifkan diri (503)");
    return;
  }
  try {
    fs.mkdirSync("/run/dropbear", { recursive: true });
  } catch {
    // direktori privilege-separation; abaikan bila sudah ada/tidak bisa dibuat
  }
  sshState = "starting";
  sshChild = spawn(
    bin,
    ["-F", "-E", "-p", `127.0.0.1:${sshPort}`, "-r", sshHostKeyPath],
    { stdio: ["ignore", "ignore", "pipe"] },
  );
  const child = sshChild;
  child.stderr?.on("data", (d: Buffer) => {
    const line = String(d).trim();
    if (line) console.error(`SSH: ${line}`);
  });
  child.once("spawn", () => {
    sshState = "running";
    sshRestartDelayMs = 2000;
    console.log(`SSH: dropbear listen di 127.0.0.1:${sshPort} (via /ssh WebSocket)`);
  });
  child.once("exit", (code, signal) => {
    if (sshChild === child) sshChild = undefined;
    if (stopping) {
      sshState = "stopped";
      return;
    }
    sshState = "error";
    const delayMs = sshRestartDelayMs;
    sshRestartDelayMs = Math.min(sshRestartDelayMs * 2, 30000);
    console.error(`SSH: dropbear keluar (code=${code}, signal=${signal}); restart dalam ${delayMs} ms`);
    setTimeout(startSshDaemon, delayMs).unref?.();
  });
}

function wsSendFrame(socket: Duplex, opcode: number, payload: Buffer): void {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  try {
    socket.write(Buffer.concat([header, payload]));
  } catch {
    // soket sudah mati
  }
}

function handleSshUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer, url: URL): void {
  const reject = (status: number, body: Record<string, unknown>): void => {
    try {
      socket.write(
        `HTTP/1.1 ${status}\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${JSON.stringify(body)}`,
      );
    } catch {
      // soket sudah mati
    }
    socket.destroy();
  };
  if (!sshEnabled) {
    reject(503, { error: "SSH dinonaktifkan (sshEnabled=false)", ssh: sshStatus() });
    return;
  }
  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const queryToken = url.searchParams.get("access_token") || "";
  if (!passwordMatches(req) && !tokenValueMatches(bearer, password) && !tokenValueMatches(queryToken, password)) {
    reject(401, {
      error: "Unauthorized: gunakan Authorization: Bearer <OPENCODE_PASSWORD> atau ?access_token=<OPENCODE_PASSWORD>",
    });
    return;
  }
  const key = req.headers["sec-websocket-key"];
  if (typeof key !== "string" || !key) {
    reject(400, { error: "Header Sec-WebSocket-Key hilang" });
    return;
  }
  if (!sshChild) startSshDaemon();
  if (!sshBinaryPath()) {
    reject(503, { error: "dropbear tidak terpasang di container (SSH tidak tersedia)", ssh: sshStatus() });
    return;
  }

  // Handshake WebSocket (RFC 6455) — klien (websocat) menunggu ini dulu.
  const accept = crypto.createHash("sha1")
    .update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
    .digest("base64");
  try {
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
  } catch {
    socket.destroy();
    return;
  }

  const tcp = net.connect(sshPort, "127.0.0.1");
  let tcpOpen = false;
  let closed = false;
  let buffer: Buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks: Buffer[] = [];

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    sshConnections = Math.max(0, sshConnections - 1);
    try {
      tcp.destroy();
    } catch {
      // sudah mati
    }
  };
  const deliver = (bytes: Buffer): void => {
    if (bytes.length && tcpOpen && !tcp.destroyed) tcp.write(bytes);
  };
  const processBuffer = (): void => {
    for (;;) {
      if (buffer.length < 2) return;
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < offset + 2) return;
        len = buffer.readUInt16BE(offset);
        offset += 2;
      } else if (len === 127) {
        if (buffer.length < offset + 8) return;
        const bigLen = buffer.readBigUInt64BE(offset);
        if (bigLen > BigInt(16 * 1024 * 1024)) {
          socket.destroy();
          cleanup();
          return;
        }
        len = Number(bigLen);
        offset += 8;
      }
      if (!masked) {
        socket.destroy();
        cleanup();
        return;
      }
      if (buffer.length < offset + 4 + len) return;
      const maskKey = buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(buffer.subarray(offset, offset + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i % 4];
      buffer = buffer.subarray(offset + len);
      if (opcode === 0x8) {
        wsSendFrame(socket, 0x8, Buffer.alloc(0));
        tcp.end();
        socket.end();
        cleanup();
        return;
      }
      if (opcode === 0x9) {
        wsSendFrame(socket, 0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x0) {
        fragChunks.push(payload);
        if (fin) {
          deliver(Buffer.concat(fragChunks));
          fragChunks = [];
          fragOpcode = 0;
        }
        continue;
      }
      if (opcode === 0x1 || opcode === 0x2) {
        fragOpcode = opcode;
        if (fin) {
          deliver(payload);
        } else {
          fragChunks = [payload];
        }
        continue;
      }
      socket.destroy();
      cleanup();
      return;
    }
  };

  tcp.once("connect", () => {
    tcpOpen = true;
    sshConnections += 1;
    if (buffer.length) processBuffer();
  });
  tcp.on("data", (chunk: Buffer) => wsSendFrame(socket, 0x2, chunk));
  tcp.once("error", () => {
    wsSendFrame(socket, 0x8, Buffer.alloc(0));
    socket.end();
    cleanup();
  });
  tcp.once("close", () => {
    if (!closed) {
      wsSendFrame(socket, 0x8, Buffer.alloc(0));
      try {
        socket.end();
      } catch {
        // sudah mati
      }
      cleanup();
    }
  });
  socket.on("data", (chunk: Buffer) => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    if (tcpOpen) processBuffer();
  });
  socket.once("close", cleanup);
  socket.once("error", cleanup);
}

function cdpWsBase(req: http.IncomingMessage): string {
  const host =
    firstHeader(req.headers["x-forwarded-host"]) || firstHeader(req.headers.host) || "";
  const proto = firstHeader(req.headers["x-forwarded-proto"]).toLowerCase() || "http";
  if (host) return `${proto === "https" ? "wss" : "ws"}://${host}`;
  const derived = publicHostForRequest(req);
  const suffix =
    (derived.tls && derived.port !== 443) || (!derived.tls && derived.port !== 80) ? `:${derived.port}` : "";
  return `${derived.tls ? "wss" : "ws"}://${derived.host}${suffix}`;
}

/**
 * Status ringkas gateway, untuk halaman "/" dan GET /api/gateway/status.
 * Tidak ada self-install saat boot: begitu request dilayani, gateway sudah
 * siap. Install yang tersisa berjalan malas SETELAH ready (engine CDP).
 */
function gatewayStatus(): Record<string, unknown> {
  return {
    ready: true,
    cdp: cdpStatus(),
    ssh: sshStatus(),
    checkedAt: new Date().toISOString(),
  };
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

registerRoute("GET", "/api/gateway/status", (_req, res) => {
  sendJson(res, 200, gatewayStatus());
});

registerRoute("GET", "/api/proxy/status", (_req, res) => {
  sendJson(res, 200, proxyStatus());
});

// Simpan URI VLESS + on/off proxy keluar OpenCode. Wajib Basic Auth
// (URI adalah secret). Menerapkan = restart sidecar + restart OpenCode.
registerRoute("POST", "/api/proxy/config", async (req, res) => {
  if (!requirePassword(req, res)) return;
  try {
    const body = await readJsonBody<Record<string, unknown>>(req);
    if (typeof body.uri === "string" && body.uri.trim() !== "") {
      if (!parseVlessUri(body.uri.trim())) {
        sendJson(res, 400, { error: "URI VLESS tidak valid (harus vless://uuid@host:port)" });
        return;
      }
      proxyState.uri = body.uri.trim();
    } else if (body.uri === "") {
      proxyState.uri = "";
    }
    if (typeof body.enabled === "boolean") proxyState.enabled = body.enabled;
    saveProxyState();
    await applyProxyState();
    sendJson(res, 200, proxyStatus());
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

registerRoute("GET", "/api/nvidia/status", (_req, res) => {
  sendJson(res, 200, nvidiaStatus());
});

// Simpan token NVIDIA NIM (+ pilihan model) dari homepage. Wajib Basic
// Auth. Menerapkan = tulis provider "nvidia" ke config OpenCode +
// restart upstream agar NVIDIA_API_KEY terbaca proses OpenCode.
registerRoute("POST", "/api/nvidia/config", async (req, res) => {
  if (!requirePassword(req, res)) return;
  try {
    const body = await readJsonBody<Record<string, unknown>>(req);
    if (body.clear === true) {
      nvidiaState = { apiKey: "", model: DEFAULT_NVIDIA_MODEL };
      saveNvidiaState();
      removeOpencodeNvidiaConfig();
      await restartOpencode();
      sendJson(res, 200, nvidiaStatus());
      return;
    }
    if (typeof body.apiKey === "string" && body.apiKey.trim() !== "") {
      const key = body.apiKey.trim();
      if (key.length < 10 || /\s/.test(key)) throw new Error("apiKey tidak valid (terlalu pendek atau mengandung spasi)");
      nvidiaState.apiKey = key;
    }
    if (typeof body.model === "string" && body.model.trim() !== "") {
      const model = body.model.trim();
      if (model.length > 120 || !/^[\w./-]+$/.test(model)) throw new Error("model tidak valid");
      nvidiaState.model = model;
    }
    saveNvidiaState();
    writeOpencodeNvidiaConfig(body.setDefault === true);
    await restartOpencode();
    sendJson(res, 200, nvidiaStatus());
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

function sendStatusPage(res: http.ServerResponse, headOnly: boolean): void {
  const st = gatewayStatus() as { ready: boolean; checkedAt: string };
  const badge = st.ready ? "READY" : "BELUM READY";
  const color = st.ready ? "#15803d" : "#b91c1c";
  // (Form pengaturan dihapus: nilai runtime hardcoded, lihat loadGatewaySettings.)
  const cst = cdpStatus() as { enabled: boolean; state: string };
  const cdpText = !cst.enabled
    ? "Nonaktif (SELFINSTALL_CDP=0)"
    : cst.state === "ready"
      ? "Siap (Moli terpasang)"
      : cst.state === "provisioning"
        ? "Sedang diinstall..."
        : cst.state === "error"
          ? "Gagal install (lihat log gateway)"
          : "Belum terinstall (otomatis saat /cdp pertama diakses)";
  const px = proxyStatus() as { enabled: boolean; configured: boolean; target: string | null };
  const proxyText = px.enabled
    ? `AKTIF via ${px.target || "-"}`
    : px.configured
      ? `Nonaktif (tersimpan: ${px.target || "-"})`
      : "Belum diatur";
  const nv = nvidiaStatus() as { configured: boolean; maskedKey: string | null; model: string };
  const nvText = nv.configured ? `Terhubung (${nv.maskedKey}) · model ${nv.model}` : "Belum terhubung";
  const escAttr = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const dbst = dbBackupStatus() as {
    ghTokenConfigured: boolean;
    lastBackup: { at?: string; sizeBytes?: number; method?: string } | null;
  };
  const dbText = dbst.lastBackup?.at
    ? `Terakhir ${dbst.lastBackup.at} · ${(Number(dbst.lastBackup.sizeBytes || 0) / 1024).toFixed(0)} KB · ${dbst.lastBackup.method || "?"}`
    : `Belum pernah backup${dbst.ghTokenConfigured ? "" : " · GH_TOKEN belum diset"}`;
  const html =
    `<!doctype html><html lang="id"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>opencweb-gateway — status self-install</title><style>` +
    `body{font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}` +
    `.card{background:#111827;border:1px solid #1f2937;border-radius:12px;padding:28px 32px;max-width:540px;width:92%}` +
    `h1{font-size:20px;margin:0 0 4px}.badge{display:inline-block;padding:4px 12px;border-radius:999px;font-weight:700;color:#fff;background:${color}}` +
    `p{color:#9ca3af;font-size:14px}table{width:100%;font-size:14px;border-collapse:collapse}td{padding:6px 0}td:first-child{color:#9ca3af}a{color:#60a5fa}` +
    `</style></head><body><div class="card"><h1>opencweb-gateway</h1>` +
    `<p>Status gateway &amp; layanan</p>` +
    `<p><span id="badge" class="badge" style="background:${color}">${badge}</span></p>` +
    `<table>` +
    `<tr><td>CDP engine (Moli)</td><td id="cdpstate">${cdpText}</td></tr>` +
    `<tr><td>Terakhir dicek</td><td id="at">${st.checkedAt}</td></tr></table>` +
    `<h3 style="margin:18px 0 6px;font-size:15px">Proxy OpenCode (VLESS)</h3>` +
    `<table><tr><td>Proxy keluar</td><td id="proxystate">${proxyText}</td></tr></table>` +
    `<p><label><input type="checkbox" id="proxyEnabled" ${px.enabled ? "checked" : ""}> Lewatkan request OpenCode lewat VLESS proxy</label></p>` +
    `<p><input id="proxyUri" type="password" autocomplete="off" placeholder="vless://... (kosongkan = tetap pakai yang tersimpan)" style="width:100%;padding:8px;border-radius:6px;border:1px solid #374151;background:#0b1220;color:#e5e7eb;box-sizing:border-box"></p>` +
    `<p><button id="proxySave" style="padding:8px 14px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer">Simpan &amp; Terapkan</button> <span id="proxyMsg"></span></p>` +
    `<p style="font-size:12px">Menyimpan URI me-restart OpenCode upstream. Perlu login Basic Auth gateway (user opencode).</p>` +
    `<h3 style="margin:18px 0 6px;font-size:15px">NVIDIA NIM (OpenCode)</h3>` +
    `<table><tr><td>Status</td><td id="nvstate">${nvText}</td></tr></table>` +
    `<p><input id="nvKey" type="password" autocomplete="off" placeholder="Token NVIDIA (nvapi-...) — kosongkan = tetap pakai yang tersimpan" style="width:100%;padding:8px;border-radius:6px;border:1px solid #374151;background:#0b1220;color:#e5e7eb;box-sizing:border-box"></p>` +
    `<p><input id="nvModel" type="text" value="${escAttr(nv.model)}" placeholder="meta/llama-3.3-70b-instruct" style="width:100%;padding:8px;border-radius:6px;border:1px solid #374151;background:#0b1220;color:#e5e7eb;box-sizing:border-box"></p>` +
    `<p><label><input type="checkbox" id="nvDefault" checked> Jadikan model default OpenCode</label></p>` +
    `<p><button id="nvSave" style="padding:8px 14px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer">Simpan &amp; Terapkan</button> <button id="nvClear" style="padding:8px 14px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer">Putuskan</button> <span id="nvMsg"></span></p>` +
    `<h3 style="margin:18px 0 6px;font-size:15px">Database OpenCode</h3>` +
    `<table><tr><td>Backup terakhir</td><td id="dbstate">${dbText}</td></tr></table>` +
    `<p><button id="dbBackupBtn" style="padding:8px 14px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer">Backup Sekarang</button> <button id="dbRestoreBtn" style="padding:8px 14px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer">Restore dari GitHub</button> <span id="dbMsg"></span></p>` +
    `<p style="font-size:12px">Backup = snapshot DB (gzip) ke branch backup di repo GitHub via GH_TOKEN platform. Restore menimpa DB saat ini (salinan lama disimpan dulu di data/backups/pre-restore-…).</p>` +
    `<p><a href="/oc">OpenCode (/oc)</a> · <a href="/logout">Logout</a></p></div>` +
    `<script>(function(){var proxyDirty=false;` +
    `async function refreshProxy(){try{var r=await fetch('/api/proxy/status');var s=await r.json();` +
    `document.getElementById('proxystate').textContent=s.enabled?('AKTIF via '+(s.target||'-')):(s.configured?('Nonaktif (tersimpan: '+(s.target||'-')+')'):'Belum diatur');` +
    `if(!proxyDirty)document.getElementById('proxyEnabled').checked=!!s.enabled;}catch(e){}}` +
    `var nvDirty=false;` +
    `async function refreshNvidia(){try{var r=await fetch('/api/nvidia/status');if(!r.ok)return;var s=await r.json();` +
    `document.getElementById('nvstate').textContent=s.configured?('Terhubung ('+(s.maskedKey||'')+') · model '+s.model):'Belum terhubung';` +
    `if(!nvDirty){var mi=document.getElementById('nvModel');if(mi&&document.activeElement!==mi)mi.value=s.model;}}catch(e){}}` +
    `['nvKey','nvModel','nvDefault'].forEach(function(id){var e=document.getElementById(id);if(e){e.addEventListener('input',function(){nvDirty=true;});e.addEventListener('change',function(){nvDirty=true;});}});` +
    `document.getElementById('nvSave').addEventListener('click',async function(){var msg=document.getElementById('nvMsg');msg.textContent='Menyimpan…';` +
    `var body={model:document.getElementById('nvModel').value,setDefault:document.getElementById('nvDefault').checked};var k=document.getElementById('nvKey').value.trim();if(k)body.apiKey=k;` +
    `try{var r=await fetch('/api/nvidia/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});` +
    `if(r.status===401){msg.textContent='401 — login dulu di /login.';return;}` +
    `var s=await r.json().catch(function(){return {};});` +
    `if(!r.ok){msg.textContent='Gagal: '+(s.error||r.status);return;}` +
    `document.getElementById('nvKey').value='';nvDirty=false;msg.textContent='Tersimpan & diterapkan (OpenCode restart).';refreshNvidia();}catch(e){msg.textContent='Error: '+e.message;}});` +
    `document.getElementById('nvClear').addEventListener('click',async function(){var msg=document.getElementById('nvMsg');msg.textContent='Memutuskan…';` +
    `try{var r=await fetch('/api/nvidia/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({clear:true})});` +
    `if(r.status===401){msg.textContent='401 — login dulu di /login.';return;}` +
    `var s=await r.json().catch(function(){return {};});` +
    `if(!r.ok){msg.textContent='Gagal: '+(s.error||r.status);return;}` +
    `nvDirty=false;msg.textContent='Diputuskan.';refreshNvidia();}catch(e){msg.textContent='Error: '+e.message;}});` +
    `var dbDirty=false;` +
    `async function refreshDb(){try{var r=await fetch('/api/db/backup/status');if(!r.ok)return;var s=await r.json();` +
    `var el=document.getElementById('dbstate');if(el)el.textContent=s.lastBackup&&s.lastBackup.at?('Terakhir '+s.lastBackup.at+' · '+Math.round((s.lastBackup.sizeBytes||0)/1024)+' KB · '+(s.lastBackup.method||'?')):('Belum pernah backup'+(s.ghTokenConfigured?'':' · GH_TOKEN belum diset'));}catch(e){}}` +
    `document.getElementById('dbBackupBtn').addEventListener('click',async function(){var msg=document.getElementById('dbMsg');msg.textContent='Membackup…';` +
    `try{var r=await fetch('/api/db/backup',{method:'POST'});if(r.status===401){msg.textContent='401 — login dulu di /login.';return;}` +
    `var s=await r.json().catch(function(){return {};});if(!r.ok){msg.textContent='Gagal: '+(s.error||r.status);return;}` +
    `msg.textContent='Backup tersimpan.';refreshDb();}catch(e){msg.textContent='Error: '+e.message;}});` +
    `document.getElementById('dbRestoreBtn').addEventListener('click',async function(){var msg=document.getElementById('dbMsg');` +
    `if(!confirm('Timpa database OpenCode saat ini dengan backup dari GitHub? Salinan saat ini disimpan dulu di data/backups/pre-restore-…'))return;` +
    `msg.textContent='Merestore…';` +
    `try{var r=await fetch('/api/db/restore',{method:'POST'});if(r.status===401){msg.textContent='401 — login dulu di /login.';return;}` +
    `var s=await r.json().catch(function(){return {};});if(!r.ok){msg.textContent='Gagal: '+(s.error||r.status);return;}` +
    `msg.textContent='Restore selesai.';refreshDb();}catch(e){msg.textContent='Error: '+e.message;}});` +
    `async function f(){try{var r=await fetch('/api/gateway/status');var s=await r.json();` +
    `var b=document.getElementById('badge');b.textContent=s.ready?'READY':'BELUM READY';` +
    `b.style.background=s.ready?'#15803d':'#b91c1c';` +
    `if(s.cdp){var dc=s.cdp;document.getElementById('cdpstate').textContent=!dc.enabled?'Nonaktif (SELFINSTALL_CDP=0)':(dc.state==='ready'?'Siap (Moli terpasang)':(dc.state==='provisioning'?'Sedang diinstall...':(dc.state==='error'?'Gagal install (lihat log gateway)':'Belum terinstall (otomatis saat /cdp pertama diakses)')));}` +
    `document.getElementById('at').textContent=s.checkedAt;}catch(e){}}` +
    `document.getElementById('proxyEnabled').addEventListener('change',function(){proxyDirty=true;});` +
    `document.getElementById('proxyUri').addEventListener('input',function(){proxyDirty=true;});` +
    `document.getElementById('proxySave').addEventListener('click',async function(){var msg=document.getElementById('proxyMsg');msg.textContent='Menyimpan…';` +
    `var body={enabled:document.getElementById('proxyEnabled').checked};var uri=document.getElementById('proxyUri').value.trim();if(uri)body.uri=uri;` +
    `try{var r=await fetch('/api/proxy/config',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});` +
    `if(r.status===401){msg.textContent='401 — login Basic Auth gateway dulu (user opencode).';return;}` +
    `var s=await r.json().catch(function(){return {};});` +
    `if(!r.ok){msg.textContent='Gagal: '+(s.error||r.status);return;}` +
    `document.getElementById('proxyUri').value='';proxyDirty=false;msg.textContent='Tersimpan & diterapkan.';refreshProxy();}catch(e){msg.textContent='Error: '+e.message;}});` +
    `f();refreshProxy();refreshNvidia();refreshDb();setInterval(function(){f();refreshProxy();refreshNvidia();refreshDb();},5000);})();</script>` +
    `</body></html>`;
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(headOnly ? undefined : html);
}

// Halaman utama "/" SENGAJA bukan OpenCode: isinya status self-install.
registerRoute("GET", "/", (_req, res) => sendStatusPage(res, false));
registerRoute("HEAD", "/", (_req, res) => sendStatusPage(res, true));

// --- Login gate (cookie session) + halaman login ---
function safeNext(v: unknown): string {
  return typeof v === "string" && v.startsWith("/") && !v.startsWith("//") && v.length <= 500 ? v : "/";
}

function cookieSecure(req: http.IncomingMessage): boolean {
  const proto = firstHeader(req.headers["x-forwarded-proto"]).toLowerCase();
  if (proto === "https") return true;
  if (proto === "http") return false;
  return (req.socket as unknown as { encrypted?: boolean }).encrypted === true;
}

function sessionCookieHeader(req: http.IncomingMessage, maxAgeSeconds: number): string {
  const secure = cookieSecure(req) ? "; Secure" : "";
  return `${SESSION_COOKIE}=${maxAgeSeconds > 0 ? sessionToken() : ""}; HttpOnly; Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${secure}`;
}

function loginPageHtml(next: string, failed: boolean): string {
  const esc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return (
    `<!doctype html><html lang="id"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<title>Login — opencweb-gateway</title><style>` +
    `body{font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}` +
    `.card{background:#111827;border:1px solid #1f2937;border-radius:12px;padding:28px 32px;max-width:380px;width:92%}` +
    `h1{font-size:20px;margin:0 0 4px}p{color:#9ca3af;font-size:14px}` +
    `input{width:100%;padding:10px;border-radius:6px;border:1px solid #374151;background:#0b1220;color:#e5e7eb;box-sizing:border-box}` +
    `button{width:100%;margin-top:10px;padding:10px;border-radius:6px;border:1px solid #374151;background:#1f2937;color:#e5e7eb;cursor:pointer}` +
    `.err{color:#f87171}</style></head><body><div class="card"><h1>opencweb-gateway</h1>` +
    `<p>Masukkan password gateway untuk melanjutkan.</p>` +
    (failed ? `<p class="err">Password salah.</p>` : "") +
    `<form method="post" action="/login">` +
    `<input type="hidden" name="next" value="${esc(next)}">` +
    `<input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus>` +
    `<button type="submit">Login</button></form></div></body></html>`
  );
}

registerRoute("GET", "/login", (req, res, _params, query) => {
  const next = safeNext(query.get("next"));
  if (hasGatewaySession(req)) {
    res.writeHead(302, { location: next });
    res.end();
    return;
  }
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(loginPageHtml(next, query.get("error") === "1"));
});

registerRoute("POST", "/login", async (req, res) => {
  const raw = await readRawBody(req);
  const isJson = (req.headers["content-type"] || "").includes("application/json");
  let given = "";
  let next = "/";
  try {
    if (isJson) {
      const body = JSON.parse(raw || "{}") as Record<string, unknown>;
      given = typeof body.password === "string" ? body.password : "";
      next = safeNext(body.next);
    } else {
      const form = new URLSearchParams(raw);
      given = form.get("password") || "";
      next = safeNext(form.get("next"));
    }
  } catch {
    given = "";
  }
  if (!tokenValueMatches(given, password)) {
    if (isJson) {
      sendJson(res, 401, { error: "password salah" });
    } else {
      res.writeHead(401, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      res.end(loginPageHtml(next, true));
    }
    return;
  }
  res.setHeader("Set-Cookie", sessionCookieHeader(req, 604800));
  if (isJson) {
    sendJson(res, 200, { ok: true, next });
  } else {
    res.writeHead(302, { location: next });
    res.end();
  }
});

registerRoute("GET", "/logout", (req, res) => {
  // Logout = cabut SEMUA sesi gateway (epoch naik): cookie lama langsung mati.
  sessionEpoch += 1;
  saveSessionState();
  const secure = cookieSecure(req) ? "; Secure" : "";
  res.setHeader("Set-Cookie", `${SESSION_COOKIE}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax${secure}`);
  res.writeHead(302, { location: "/login" });
  res.end();
});

// (Tidak ada endpoint settings: nilai runtime hardcoded di loadGatewaySettings.)
registerRoute("GET", "/api/db/backup/status", (_req, res) => {
  sendJson(res, 200, dbBackupStatus());
});

registerRoute("POST", "/api/db/backup", async (req, res) => {
  if (!requirePassword(req, res)) return;
  if (dbOpInFlight) {
    sendJson(res, 409, { error: "operasi database lain sedang berjalan" });
    return;
  }
  dbOpInFlight = true;
  try {
    const rec = await backupDb();
    sendJson(res, 200, { ok: true, ...rec });
  } catch (err) {
    sendJson(res, dbOpErrorStatus(err), { error: err instanceof Error ? err.message : String(err) });
  } finally {
    dbOpInFlight = false;
  }
});

registerRoute("POST", "/api/db/restore", async (req, res) => {
  if (!requirePassword(req, res)) return;
  if (dbOpInFlight) {
    sendJson(res, 409, { error: "operasi database lain sedang berjalan" });
    return;
  }
  dbOpInFlight = true;
  try {
    const out = await restoreDb();
    sendJson(res, 200, { ok: true, ...out });
  } catch (err) {
    sendJson(res, dbOpErrorStatus(err), { error: err instanceof Error ? err.message : String(err) });
  } finally {
    dbOpInFlight = false;
  }
});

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
    cdp: cdpStatus(),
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
  const st = xrayStatus();
  if (!hasGatewaySession(_req) && !passwordMatches(_req)) {
    const { configPath: _cp, binary: _b, ...pub } = st;
    sendJson(res, 200, pub);
    return;
  }
  sendJson(res, 200, st);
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
  killChild(proxySidecar, signal);
  killChild(sshChild, signal);
  setTimeout(() => process.exit(0), 1500).unref();
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function opencodeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENCODE_PASSWORD: password,
    XDG_DATA_HOME: dataHome,
    XDG_CONFIG_HOME: configHome,
  };
  if (proxyState.enabled && proxyState.uri && proxySidecarRunning) {
    const proxyUrl = `http://127.0.0.1:${proxyClientPort}`;
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.NO_PROXY = "127.0.0.1,localhost";
    env.no_proxy = "127.0.0.1,localhost";
  }
  const nvKey = effectiveNvidiaApiKey();
  if (nvKey) env.NVIDIA_API_KEY = nvKey;
  return env;
}

let opencodeRestarting = false;

function startOpencode(): void {
  opencode = spawn(opencodeBinary(), ["serve", "--hostname", "127.0.0.1", "--port", String(upstreamPort)], {
    cwd: workspace,
    env: opencodeEnv(),
    stdio: "ignore",
  });
  opencode.once("error", (error) => {
    console.error(`Could not start the pinned OpenCode server: ${error.message}`);
    process.exit(1);
  });
  opencode.once("exit", (code, signal) => {
    if (opencodeRestarting || stopping) return;
    console.error(`OpenCode process exited unexpectedly (code=${code}, signal=${signal}).`);
    server?.close(() => process.exit(code || 1));
    setTimeout(() => process.exit(1), 2000).unref();
  });
}

let opencodeRestartPromise: Promise<void> | null = null;

function restartOpencode(): Promise<void> {
  if (opencodeRestartPromise) return opencodeRestartPromise;
  opencodeRestartPromise = restartOpencodeOnce().finally(() => {
    opencodeRestartPromise = null;
  });
  return opencodeRestartPromise;
}

function restartOpencodeOnce(): Promise<void> {
  return new Promise((resolve) => {
    if (!opencode || opencode.exitCode !== null) {
      startOpencode();
      resolve();
      return;
    }
    opencodeRestarting = true;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      opencodeRestarting = false;
      startOpencode();
      resolve();
    };
    opencode.once("exit", finish);
    try {
      opencode.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    setTimeout(() => {
      if (done) return;
      try {
        opencode?.kill("SIGKILL");
      } catch {
        // biarkan finish dari handler exit / recheck
      }
      let tries = 0;
      const recheck = setInterval(() => {
        tries++;
        if (done) {
          clearInterval(recheck);
          return;
        }
        if (!opencode || opencode.exitCode !== null || tries >= 20) {
          clearInterval(recheck);
          finish();
        }
      }, 500);
      recheck.unref?.();
    }, 5000).unref();
  });
}

let applyProxyRunning: Promise<void> | null = null;

function stopOpencode(): Promise<void> {
  if (opencodeRestartPromise) return opencodeRestartPromise.then(() => stopOpencode());
  return new Promise((resolve) => {
    if (!opencode || opencode.exitCode !== null) {
      resolve();
      return;
    }
    opencodeRestarting = true;
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      opencodeRestarting = false;
      resolve();
    };
    opencode.once("exit", finish);
    try {
      opencode.kill("SIGTERM");
    } catch {
      finish();
      return;
    }
    setTimeout(() => {
      if (done) return;
      try {
        opencode?.kill("SIGKILL");
      } catch {
        // biarkan finish dari handler exit / recheck
      }
      let tries = 0;
      const recheck = setInterval(() => {
        tries++;
        if (done) {
          clearInterval(recheck);
          return;
        }
        if (!opencode || opencode.exitCode !== null || tries >= 20) {
          clearInterval(recheck);
          finish();
        }
      }, 500);
      recheck.unref?.();
    }, 5000).unref();
  });
}

async function applyProxyState(): Promise<void> {
  if (applyProxyRunning) return applyProxyRunning;
  applyProxyRunning = (async (): Promise<void> => {
    if (proxyState.enabled && proxyState.uri) {
      stopProxySidecar();
      startProxySidecar();
      await delay(800);
      if (!proxySidecarRunning) {
        console.error(`PROXY: sidecar tidak kunjung jalan (${proxySidecarError || "unknown"}); OpenCode di-restart TANPA proxy`);
      }
    } else {
      stopProxySidecar();
    }
    await restartOpencode();
    console.log(`PROXY: diterapkan enabled=${proxyState.enabled && !!proxyState.uri} target=${proxyTargetLabel()}`);
  })();
  try {
    await applyProxyRunning;
  } finally {
    applyProxyRunning = null;
  }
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
    if (stopping || !xrayEnabled) return;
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
  startProxySidecar();
  writeOpencodeNvidiaConfig(false);
  startOpencode();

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
  // Upstream OpenCode dijaga Basic Auth dengan password yang sama. Browser
  // tidak selalu mengirim header itu (mis. handshake WebSocket terminal saat
  // login lewat cookie /login), jadi gateway yang menyuntikkannya.
  const upstreamAuth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const injectUpstreamAuth = (proxyReq: http.ClientRequest): void => {
    if (password) proxyReq.setHeader("authorization", upstreamAuth);
  };
  proxy.on("proxyReq", injectUpstreamAuth);
  proxy.on("proxyReqWs", injectUpstreamAuth);
  const xrayProxy = makeProxy(`http://127.0.0.1:${xrayPort}`, "Xray");
  const cdpProxy = makeProxy("http://127.0.0.1:9223", "CDP/Moli");

  // Proxy khusus /oc: dokumen HTML-nya disuntik script bootstrap yang
  // me-replace URL /oc/... menjadi /... SEBELUM bundle SPA jalan. Router
  // internal OpenCode hanya mengenali rute root (/server/<srv>/session/<id>
  // dsb) dan membuang "Unrecognised route!" untuk path /oc — base path di
  // bundle-nya hardcoded "/" saat build, jadi tidak bisa diubah dari luar.
  // Script suntikan ditambahkan hash-nya ke CSP upstream (script-src).
  const ocProxy = httpProxy.createProxyServer({
    target: `http://127.0.0.1:${upstreamPort}`,
    changeOrigin: true,
    xfwd: true,
    ws: true,
    selfHandleResponse: true,
    proxyTimeout: 120_000,
    timeout: 120_000,
  });
  ocProxy.on("error", (_error, _request, responseOrSocket) => {
    const maybeResponse = responseOrSocket as http.ServerResponse;
    if (responseOrSocket && typeof maybeResponse.writeHead === "function") {
      if (!maybeResponse.headersSent) {
        maybeResponse.writeHead(502, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        });
      }
      maybeResponse.end("OpenCode is starting or unavailable. Try again shortly.\n");
    } else if (responseOrSocket && !responseOrSocket.destroyed) {
      responseOrSocket.destroy();
    }
  });
  ocProxy.on("proxyReq", (proxyReq: http.ClientRequest) => {
    proxyReq.removeHeader("accept-encoding");
    injectUpstreamAuth(proxyReq);
  });
  ocProxy.on("proxyReqWs", injectUpstreamAuth);
  ocProxy.on(
    "proxyRes",
    (proxyRes: http.IncomingMessage, _req: http.IncomingMessage, res: http.ServerResponse) => {
      const headers: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (v !== undefined) headers[k] = v;
      }
      // Cookie session hasil login Basic tidak boleh hilang saat header
      // upstream ditulis ulang di sini.
      const bootstrapCookie = res.getHeader("set-cookie");
      if (bootstrapCookie !== undefined) {
        const extra = Array.isArray(bootstrapCookie) ? bootstrapCookie.map(String) : [String(bootstrapCookie)];
        const existing = headers["set-cookie"];
        headers["set-cookie"] = [
          ...(existing === undefined ? [] : Array.isArray(existing) ? existing : [existing]),
          ...extra,
        ];
      }
      const ct = String(proxyRes.headers["content-type"] || "");
      if (!ct.includes("text/html")) {
        res.writeHead(proxyRes.statusCode || 502, headers);
        proxyRes.pipe(res);
        return;
      }
      const chunks: Buffer[] = [];
      proxyRes.on("data", (c: Buffer) => chunks.push(c));
      proxyRes.once("end", () => {
        let body = Buffer.concat(chunks);
      try {
        const inject = `(function(){var p=location.pathname;if(p==="/oc"||p.indexOf("/oc/")===0){history.replaceState(history.state,"",(p.slice(3)||"/")+location.search+location.hash);}})();`;
        const scriptTag = `<script>${inject}</script>`;
        const hash = crypto.createHash("sha256").update(inject).digest("base64");
        let html = body.toString("utf8");
        html = html.replace(/<meta[^>]*http-equiv=["']content-security-policy["'][^>]*>/gi, "");
        html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => m + scriptTag) : scriptTag + html;
        body = Buffer.from(html, "utf8");
        const csp = headers["content-security-policy"];
        if (typeof csp === "string" && csp) {
          const dirs = csp.split(";").map((d) => d.trim()).filter(Boolean);
          const token = `'sha256-${hash}'`;
          let found = false;
          for (let i = 0; i < dirs.length; i++) {
            if (dirs[i].startsWith("script-src")) {
              found = true;
              if (!dirs[i].includes(token)) dirs[i] = `${dirs[i]} ${token}`;
            }
          }
          if (!found) dirs.push(`script-src 'self' ${token}`);
          headers["content-security-policy"] = dirs.join("; ");
        }
      } catch (err) {
        console.error("OC: gagal injeksi bootstrap script:", err instanceof Error ? err.message : String(err));
      }
      delete headers["content-length"];
      delete headers["transfer-encoding"];
      delete headers["content-encoding"];
      res.writeHead(proxyRes.statusCode || 200, headers);
      res.end(body);
    });
  });

  async function handleCdpUpgrade(
    req: http.IncomingMessage,
    socket: Duplex,
    head: Buffer,
    url: URL,
  ): Promise<void> {
    const reject = (status: number, body: Record<string, unknown>): void => {
      try {
        socket.write(
          `HTTP/1.1 ${status}\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\n\r\n${JSON.stringify(body)}`,
        );
      } catch {
        // socket sudah mati
      }
      socket.destroy();
    };
    if (!cdpEnabled) {
      reject(503, { error: "CDP dinonaktifkan (SELFINSTALL_CDP=0)" });
      return;
    }
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const queryToken = url.searchParams.get("access_token") || "";
    if (!passwordMatches(req) && !tokenValueMatches(queryToken, password)) {
      reject(401, {
        error: "Unauthorized: gunakan Authorization: Bearer <OPENCODE_PASSWORD> atau ?access_token=<OPENCODE_PASSWORD>",
      });
      return;
    }
    if (cdpMaxSessions > 0 && cdpSessions.size >= cdpMaxSessions) {
      reject(429, { error: "Session limit reached", maxSessions: cdpMaxSessions, activeSessions: cdpSessions.size });
      return;
    }
    const keepAlive = parseKeepAlive(url.searchParams.get("keep_alive"));
    const sessionId = crypto.randomUUID();
    // Reservasi slot sesi SEKARANG (sebelum spawn/wait) agar burst koneksi
    // paralel tidak bisa menembus batas maxSessions.
    cdpSessions.set(sessionId, { child: undefined, createdAt: new Date().toISOString(), keepAliveMs: keepAlive });

    if (!cdpInstalled()) {
      triggerCdpInstall();
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline && !cdpInstalled()) await delay(500);
    }
    if (!cdpInstalled()) {
      cdpSessions.delete(sessionId);
      reject(503, {
        error: "Moli (CDP engine) belum siap",
        moliReady: cdpState(),
        ...(cdpInstallError ? { installError: cdpInstallError } : {}),
      });
      return;
    }

    let child: ChildProcess | undefined;
    let closed = false;
    let proxied = false;
    let timer: NodeJS.Timeout | undefined;
    let exitInfo = "";
    let stderrTail = "";
    let reservedPort = 0;
    const cleanup = (): void => {
      if (closed) return;
      closed = true;
      if (timer) clearTimeout(timer);
      cdpSessions.delete(sessionId);
      releaseCdpPort(reservedPort);
      if (child) {
        try {
          child.kill("SIGTERM");
        } catch {
          // sudah mati
        }
        const c = child;
        setTimeout(() => {
          try {
            c.kill("SIGKILL");
          } catch {
            // sudah mati
          }
        }, 2000).unref();
      }
      console.log(`CDP: session=${sessionId} closed (active=${cdpSessions.size})`);
    };
    const touch = (): void => {
      if (timer) clearTimeout(timer);
      if (keepAlive > 0) {
        timer = setTimeout(() => {
          console.log(`CDP: session=${sessionId} keep_alive expired after ${keepAlive}ms`);
          try {
            socket.destroy();
          } catch {
            // sudah mati
          }
          cleanup();
        }, keepAlive);
        timer.unref?.();
      }
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);
    touch();

    try {
      const bin = cdpBinary();
      const port = await getFreePort();
      reservedPort = port;
      child = spawn(bin, ["serve", "--layout", "--host", "127.0.0.1", "--port", String(port)], {
        env: { ...process.env },
        stdio: ["ignore", "ignore", "pipe"],
      });
      const cp = child;
      cp.stderr?.on("data", (d: Buffer) => {
        stderrTail = (stderrTail + String(d)).slice(-2000);
      });
      cp.once("exit", (code, signal) => {
        exitInfo = signal ? `signal=${signal}` : `code=${code}`;
        if (!closed) {
          try {
            socket.destroy();
          } catch {
            // sudah mati
          }
          cleanup();
        }
      });
      const wsUrl = await waitMoliWs(port, cp);
      if (closed || socket.destroyed) {
        cleanup();
        return;
      }
      const target = new URL(wsUrl);
      const entry = cdpSessions.get(sessionId);
      if (entry) entry.child = cp;
      touch();
      socket.on("data", touch);
      req.url = target.pathname + target.search;
      proxied = true;
      cdpProxy.ws(req, socket, head, { target: `http://127.0.0.1:${port}` });
      console.log(`CDP: session=${sessionId} moli pid=${cp.pid} port=${port} keepAlive=${keepAlive}ms`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`CDP: gagal spawn/proxy moli: ${msg} ${exitInfo} ${stderrTail.trim().split("\n").filter(Boolean).slice(-3).join(" | ")}`);
      cleanup();
      if (!proxied) {
        reject(503, { error: `CDP engine gagal start: ${msg}` });
      } else {
        try {
          socket.destroy();
        } catch {
          // sudah mati
        }
      }
    }
  }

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

    // --- Login gate: homepage, /api/*, dan halaman /cdp wajib login ---
    // Login = cookie session (/login) ATAU Basic Auth gateway yang sama.
    // Sengaja TIDAK digate di sini: /login + /logout (halaman login itu
    // sendiri), /readyz + /healthz (healthcheck platform),
    // /api/xray/status (smoke test tanpa secret), path Xray itu sendiri
    // (client VLESS), serta /oc & sisanya ke upstream (auth Basic OpenCode
    // sendiri yang menjaga).
    const gateMethod = (request.method || "GET").toUpperCase();
    const needsGate =
      pathname === "/" ||
      (pathname.startsWith("/api/") && pathname !== "/api/xray/status") ||
      pathname === cdpPath ||
      pathname.startsWith(`${cdpPath}/`) ||
      pathname === sshPath ||
      pathname.startsWith(`${sshPath}/`);
    if (needsGate && !hasGatewaySession(request) && !passwordMatches(request)) {
      const accept = String(request.headers.accept || "");
      if ((gateMethod === "GET" || gateMethod === "HEAD") && accept.includes("text/html")) {
        response.writeHead(302, { location: `/login?next=${encodeURIComponent(pathname + rawSearch)}` });
        response.end();
      } else {
        response.writeHead(401, {
          "www-authenticate": 'Basic realm="opencweb-gateway"',
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        response.end(JSON.stringify({ error: "unauthorized: login di /login atau sertakan Authorization Basic" }));
      }
      return;
    }

    // Basic Auth yang berhasil juga menanam cookie session, supaya
    // handshake WebSocket berikutnya (yang tidak membawa header Basic)
    // tetap lolos gate.
    if (!hasGatewaySession(request) && passwordMatches(request)) {
      response.setHeader("set-cookie", sessionCookieHeader(request, 604800));
    }

    // --- OpenCode Web di /oc (strip prefix) ---
    // UI-nya memakai aset/API absolut dari origin root (/assets/*, /api/*),
    // jadi hanya dokumen awal yang di-strip di sini; sisanya jatuh ke
    // proxy fallback di bawah seperti sebelumnya. "/" sendiri adalah
    // halaman status (rute custom), bukan OpenCode.
    if (pathname === ocPath || pathname.startsWith(`${ocPath}/`)) {
      request.url = (pathname.slice(ocPath.length) || "/") + rawSearch;
      ocProxy.web(request, response);
      return;
    }

    // --- CDP (Moli) di /cdp: halaman status + health/api + json/version ---
    // WS browser ditangani handler upgrade khusus di bawah (satu proses
    // moli per koneksi). Path HTTP lain di bawah /cdp tidak di-proxy ke
    // mana pun: 503 saat provisioning, 404 sesudah siap.
    if (pathname === cdpPath || pathname.startsWith(`${cdpPath}/`)) {
      if (!cdpEnabled) {
        sendJson(response, 503, { error: "CDP dinonaktifkan (SELFINSTALL_CDP=0)" });
        return;
      }
      const sub = pathname.slice(cdpPath.length) || "/";
      const method0 = (request.method || "GET").toUpperCase();
      if (method0 === "GET" && sub === "/") {
        const wsBase = cdpWsBase(request);
        const esc = (s: string): string =>
          s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        const stateLabel =
          cdpState() === "ready"
            ? "Siap (Moli terpasang)"
            : cdpInstalling
              ? "Sedang diinstall..."
              : cdpInstallError
                ? "Gagal install (lihat log gateway)"
                : "Belum terinstall (install otomatis saat endpoint WS pertama dipakai)";
        const html =
          `<!doctype html><html lang="id"><head><meta charset="utf-8">` +
          `<meta name="viewport" content="width=device-width,initial-scale=1">` +
          `<title>CDP (Moli) — opencweb-gateway</title><style>` +
          `body{font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0}` +
          `.card{background:#111827;border:1px solid #1f2937;border-radius:12px;padding:28px 32px;max-width:640px;width:92%}` +
          `h1{font-size:20px;margin:0 0 4px}code{background:#0b1220;border:1px solid #1f2937;border-radius:6px;padding:2px 6px;word-break:break-all}` +
          `p,li{color:#9ca3af;font-size:14px}a{color:#60a5fa}` +
          `</style></head><body><div class="card"><h1>CDP (Moli)</h1>` +
          `<p>Mesin Chrome DevTools Protocol untuk Puppeteer/Playwright. Status: <b id="cdpstate">${stateLabel}</b></p>` +
          `<p>Endpoint WS: <code>${esc(wsBase)}${cdpPath}/devtools/browser?keep_alive=600000</code></p>` +
          `<p>Auth: header <code>Authorization: Bearer &lt;OPENCODE_PASSWORD&gt;</code> atau <code>?access_token=&lt;OPENCODE_PASSWORD&gt;</code></p>` +
          `<p><a href="${cdpPath}/health">/cdp/health</a> · <a href="${cdpPath}/api">/cdp/api</a> · <a href="/">status gateway</a></p></div>` +
          `<script>(function(){async function f(){try{var r=await fetch('/cdp/health');var s=await r.json();` +
          `document.getElementById('cdpstate').textContent=s.cdpReady?'Siap (Moli terpasang)':(s.moliReady==='provisioning'?'Sedang diinstall...':(s.moliReady==='error'?'Gagal install (lihat log gateway)':'Belum terinstall'));}catch(e){}}f();setInterval(f,5000);})();</script>` +
          `</body></html>`;
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(html);
        return;
      }
      if (method0 === "GET" && sub === "/health") {
        sendJson(response, 200, {
          status: "ok",
          engine: "moli",
          moliReady: cdpState(),
          cdpReady: cdpInstalled(),
          activeSessions: cdpSessions.size,
          maxSessions: cdpMaxSessions,
          binary: cdpBinary(),
          binaryExists: cdpInstalled(),
          home: cdpHome,
          keepAliveDefaultMs: cdpKeepAliveDefaultMs,
          keepAliveMaxMs: cdpMaxKeepAliveMs,
          ...(cdpInstallError ? { installError: cdpInstallError } : {}),
          auth: "bearer or access_token",
          endpoints: [`${cdpPath}/devtools/browser`, `${cdpPath}/browser-run/devtools/browser`],
        });
        return;
      }
      if (method0 === "GET" && sub === "/api") {
        const qs = cdpKeepAliveDefaultMs > 0 ? `?keep_alive=${cdpKeepAliveDefaultMs}` : "";
        sendJson(response, 200, {
          service: "browser-run-cdp (via opencweb-gateway)",
          compatibleWith: "Cloudflare Browser Run CDP",
          connect: `${cdpWsBase(request)}${cdpPath}/devtools/browser${qs}`,
          auth: "Authorization: Bearer <OPENCODE_PASSWORD> atau ?access_token=<OPENCODE_PASSWORD>",
          health: `${cdpPath}/health`,
          homepage: `${cdpPath}/`,
        });
        return;
      }
      if (method0 === "GET" && sub === "/json/version") {
        if (!cdpInstalled()) {
          triggerCdpInstall();
          sendJson(response, 503, {
            error: "Moli belum terinstall; provisioning dimulai, coba lagi nanti",
            moliReady: cdpState(),
          });
          return;
        }
        sendJson(response, 200, {
          Browser: "Moli/CDP",
          "Protocol-Version": "1.3",
          webSocketDebuggerUrl: `${cdpWsBase(request)}${cdpPath}/devtools/browser`,
        });
        return;
      }
      if (!cdpInstalled()) {
        triggerCdpInstall();
        sendJson(response, 503, {
          error: "CDP provisioning belum siap",
          moliReady: cdpState(),
          hint: "Tunggu engine Moli terpasang lalu coba lagi; status di /cdp/health",
        });
        return;
      }
      sendJson(response, 404, {
        error: "Not Found",
        hint: `WS endpoint: ${cdpWsBase(request)}${cdpPath}/devtools/browser`,
      });
      return;
    }

    // --- SSH di /ssh: halaman perintah Termux + health -------------------
    // Transport SSH sungguhannya lewat upgrade WebSocket /ssh (handler
    // khusus di bawah) ke dropbear loopback. Halaman ini wajib login
    // (sudah digate needsGate di atas) karena perintahnya memuat
    // access_token = OPENCODE_PASSWORD, sama seperti halaman /xray
    // yang memuat UUID.
    if (pathname === sshPath || pathname.startsWith(`${sshPath}/`)) {
      if (!sshEnabled) {
        sendJson(response, 503, { error: "SSH dinonaktifkan (sshEnabled=false)", ssh: sshStatus() });
        return;
      }
      const sshSub = pathname.slice(sshPath.length) || "/";
      const sshMethod = (request.method || "GET").toUpperCase();
      if (sshMethod === "GET" && sshSub === "/health") {
        sendJson(response, 200, {
          status: "ok",
          ssh: sshStatus(),
          wsEndpoint: `${cdpWsBase(request)}${sshPath}`,
          auth: "Authorization: Bearer <OPENCODE_PASSWORD> atau ?access_token=<OPENCODE_PASSWORD>",
        });
        return;
      }
      if (sshMethod === "GET" && sshSub === "/") {
        const escSsh = (s: string): string =>
          s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
        const wsUrl = `${cdpWsBase(request)}${sshPath}?access_token=${encodeURIComponent(password)}`;
        const sshCmd =
          `ssh -o "ProxyCommand=websocat -b - '${wsUrl}'" ` +
          `-o StrictHostKeyChecking=accept-new -p ${sshPort} root@127.0.0.1`;
        const stateLabel = sshState === "running"
          ? "Siap (dropbear berjalan)"
          : sshState === "unavailable"
            ? "Tidak tersedia (dropbear belum terpasang di container)"
            : `Status: ${sshState}`;
        const html = `<!doctype html><html lang="id"><head><meta charset="utf-8">` +
          `<meta name="viewport" content="width=device-width,initial-scale=1">` +
          `<title>SSH — opencweb-gateway</title><style>` +
          `body{font-family:system-ui,sans-serif;background:#0b1220;color:#e5e7eb;display:flex;min-height:100vh;margin:0}` +
          `.card{background:#111827;border:1px solid #1f2937;border-radius:12px;padding:28px 32px;max-width:720px;width:92%;margin:auto}` +
          `h1{font-size:20px;margin:0 0 4px}code{background:#0b1220;border:1px solid #1f2937;border-radius:6px;padding:2px 6px;word-break:break-all}` +
          `pre{background:#0b1220;border:1px solid #1f2937;border-radius:8px;padding:12px;overflow:auto}` +
          `p,li{color:#9ca3af;font-size:14px}a{color:#60a5fa}` +
          `</style></head><body><div class="card">` +
          `<h1>SSH (dropbear via WebSocket)</h1>` +
          `<p>Shell SSH ke dalam container ini (dropbear loopback, diakses lewat WebSocket /ssh). Status: <b>${escSsh(stateLabel)}</b></p>` +
          `<p>Di Termux (sekali saja): <code>pkg install -y websocat openssh</code></p>` +
          `<p>Lalu konek:</p><pre>${escSsh(sshCmd)}</pre>` +
          `<p>Password SSH: password gateway yang sama (user <code>root</code>). ` +
          `Tanpa root, attach hanya bisa ke proses se-uid (termasuk Termux sendiri) / aplikasi Gadget / debuggable pada konteks yang tepat — ` +
          `aplikasi sistem lain butuh frida-server root, lihat docs/GADGET-ROOT.md.</p>` +
          `<p><a href="${sshPath}/health">/ssh/health</a> · <a href="/">status gateway</a></p>` +
          `</div></body></html>`;
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        response.end(html);
        return;
      }
      sendJson(response, 404, {
        error: "Not Found",
        hint: `WS endpoint SSH: ${cdpWsBase(request)}${sshPath} (ProxyCommand websocat dari Termux)`,
      });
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
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(request.url || "/", "http://localhost");
      pathname = parsedUrl.pathname;
      rawSearch = parsedUrl.search;
    } catch {
      // pakai pathname mentah
    }

    // Xray VLESS WebSocket: path dipertahankan persis (/xray), sesuai wsSettings.path di config Xray.
    if (pathname === xrayWsPath) {
      xrayProxy.ws(request, socket, head);
      return;
    }
    if (pathname === sshPath || pathname.startsWith(`${sshPath}/`)) {
      if (!parsedUrl) {
        socket.destroy();
        return;
      }
      handleSshUpgrade(request, socket, head, parsedUrl);
      return;
    }
    if (
      pathname === `${cdpPath}/devtools/browser` ||
      pathname === `${cdpPath}/browser-run/devtools/browser`
    ) {
      if (!parsedUrl) {
        socket.destroy();
        return;
      }
      void handleCdpUpgrade(request, socket, head, parsedUrl);
      return;
    }
    if (pathname === cdpPath || pathname.startsWith(`${cdpPath}/`)) {
      socket.destroy();
      return;
    }
    if (pathname === ocPath || pathname.startsWith(`${ocPath}/`)) {
      if (!hasGatewaySession(request) && !passwordMatches(request)) {
        try {
          socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        } catch {
          // socket sudah mati
        }
        socket.destroy();
        return;
      }
      request.url = (pathname.slice(ocPath.length) || "/") + rawSearch;
      ocProxy.ws(request, socket, head);
      return;
    }
    if (!hasGatewaySession(request) && !passwordMatches(request)) {
      try {
        socket.write(
          'HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nWWW-Authenticate: Basic realm="opencweb-gateway"\r\n\r\n',
        );
      } catch {
        // socket sudah mati
      }
      socket.destroy();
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
  startSshDaemon();

  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  main();
}

export { routes, dynamicRoutes, dynamicDefs, opencodeBinary, dbPath, xrayStatus, gatewayStatus, proxyStatus, cdpStatus, sshStatus, nvidiaStatus, dbBackupStatus };
// readJsonBody tersedia untuk rute POST baru yang ditambahkan di file ini.
export { readJsonBody, sendJson };
