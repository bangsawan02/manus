#!/usr/bin/env node
/**
 * Salin DB OpenCode yang sedang berjalan (~/.local/share/opencode/opencode.db)
 * ke workspace project (data/opencode/opencode.db) dengan cara yang aman.
 *
 * DB sumber memakai WAL, jadi file .db saja tidak lengkap/terkini. Script ini
 * memakai `VACUUM INTO` lewat node:sqlite (read-only di sumber) sehingga
 * hasilnya satu file .db yang sudah ter-checkpoint dan konsisten — tanpa
 * perlu menyalin file -wal/-shm dan tanpa menghentikan OpenCode.
 *
 * Pakai ulang kapan saja untuk me-refresh snapshot:
 *   node scripts/copy-opencode-db.mjs            (tolak kalau tujuan sudah ada)
 *   node scripts/copy-opencode-db.mjs --force    (tulis ulang snapshot)
 *
 * Override sumber/tujuan:
 *   SOURCE_DB=/path/lain.db DEST_DB=/path/lain.db node scripts/copy-opencode-db.mjs --force
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const projectRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const force = process.argv.includes("--force");

const source =
  process.env.SOURCE_DB || path.join(process.env.HOME || "", ".local/share/opencode/opencode.db");
const dest =
  process.env.DEST_DB || path.join(projectRoot, "data", "opencode", "opencode.db");

if (!fs.existsSync(source)) {
  console.error(`Sumber tidak ditemukan: ${source}`);
  process.exit(1);
}
if (fs.existsSync(dest) && !force) {
  console.error(`Tujuan sudah ada: ${dest}\nPakai --force untuk menulis ulang snapshot.`);
  process.exit(1);
}

fs.mkdirSync(path.dirname(dest), { recursive: true });
if (fs.existsSync(dest)) fs.unlinkSync(dest);
// VACUUM INTO menghasilkan satu file utuh; buang sisa WAL/SHM tujuan lama.
for (const suffix of ["-wal", "-shm"]) {
  if (fs.existsSync(dest + suffix)) fs.unlinkSync(dest + suffix);
}

const db = new DatabaseSync(source, { readOnly: true });
try {
  const escaped = dest.replaceAll("'", "''");
  db.exec(`VACUUM INTO '${escaped}'`);
} finally {
  db.close();
}
// DB berisi riwayat sesi: samakan permission dengan DB sumber (0600).
fs.chmodSync(dest, 0o600);

// Verifikasi hasil (read-only): integrity + hitung baris penting, tanpa isi chat.
const check = new DatabaseSync(dest, { readOnly: true });
try {
  const integrity = check.prepare("PRAGMA integrity_check").get();
  const count = (table) => {
    try {
      return check.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c;
    } catch {
      return null;
    }
  };
  console.log(`source : ${source}`);
  console.log(`dest   : ${dest}`);
  console.log(`size   : ${fs.statSync(dest).size} bytes`);
  console.log(`integrity_check : ${Object.values(integrity).join(", ")}`);
  console.log(
    `sessions=${count("session_v2")} projects=${count("project")} messages=${count("session_message")}`,
  );
} finally {
  check.close();
}
