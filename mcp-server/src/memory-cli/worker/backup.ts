/**
 * `mycobrain-memory backup`: a pg_dump of the memory schema to a local
 * directory, with rotation.
 *
 * The service login the agents use holds no table privileges, by design, so
 * it cannot dump anything. A backup needs a role that can read the schema
 * (usually the schema owner): `backup.databaseUrlRef` points at it with
 * env:NAME or file:/path, so the connection string is never stored in the
 * config, and MEMORY_BACKUP_DATABASE_URL overrides it for one run.
 *
 * The password goes to pg_dump through its environment, never its argument
 * list, which any user on the machine can read. Each dump is written to a
 * temporary name, checked with `pg_restore --list` when that is available, and
 * only then renamed into place, so a half-written file never counts as a
 * backup and never pushes a good one out of the rotation.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveCredentialRef, type Env } from "../config.js";
import { ensurePrivateDir } from "../files.js";
import { findCommand } from "./model.js";
import type { WorkerSettings } from "./settings.js";

export interface BackupResult {
  outcome: "written" | "skipped" | "failed";
  reason?: string;
  file?: string;
  bytes?: number;
  verified?: boolean;
  kept?: number;
  removed?: number;
}

export function backupUrl(env: Env, s: WorkerSettings["backup"]): string | undefined {
  if (env.MEMORY_BACKUP_DATABASE_URL) return env.MEMORY_BACKUP_DATABASE_URL;
  if (!s.databaseUrlRef) return undefined;
  return resolveCredentialRef(s.databaseUrlRef, env);
}

/** libpq environment for a connection string, so no secret appears in argv. */
export function pgEnv(url: string, base: Env): Record<string, string> {
  const u = new URL(url);
  const env: Record<string, string> = {};
  for (const k of ["HOME", "PATH", "LANG", "LC_ALL", "TMPDIR", "PGSSLMODE", "PGSSLROOTCERT"]) {
    const v = base[k];
    if (v) env[k] = v;
  }
  if (u.hostname) env.PGHOST = decodeURIComponent(u.hostname.replace(/^\[|\]$/g, ""));
  if (u.port) env.PGPORT = u.port;
  if (u.username) env.PGUSER = decodeURIComponent(u.username);
  if (u.password) env.PGPASSWORD = decodeURIComponent(u.password);
  const db = decodeURIComponent(u.pathname.replace(/^\//, ""));
  if (db) env.PGDATABASE = db;
  const sslmode = u.searchParams.get("sslmode");
  if (sslmode) env.PGSSLMODE = sslmode;
  env.PGCONNECT_TIMEOUT = "15";
  return env;
}

function exec(bin: string, args: string[], env: Record<string, string>, timeoutMs: number): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stderr.on("data", (d: Buffer) => { if (stderr.length < 20_000) stderr += d.toString("utf8"); });
    child.on("error", () => { clearTimeout(timer); resolve({ code: 127, stderr: "could not start" }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stderr }); });
  });
}

/** Keep the newest `keep` dumps; remove the rest. */
export function rotate(dir: string, keep: number): { kept: number; removed: number } {
  let files: Array<{ f: string; m: number }> = [];
  try {
    files = fs.readdirSync(dir).filter((f) => /^memory-\d{8}T\d{6}Z\.dump$/.test(f))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }));
  } catch {
    return { kept: 0, removed: 0 };
  }
  files.sort((a, b) => b.m - a.m || b.f.localeCompare(a.f));
  const old = files.slice(keep);
  for (const { f } of old) fs.rmSync(path.join(dir, f), { force: true });
  return { kept: files.length - old.length, removed: old.length };
}

export async function runBackup(env: Env, s: WorkerSettings["backup"], now = new Date()): Promise<BackupResult> {
  const pgDump = findCommand("pg_dump", env);
  if (!pgDump) return { outcome: "skipped", reason: "pg_dump is not installed or not on PATH; install the PostgreSQL client tools to enable backups" };
  let url: string | undefined;
  try {
    url = backupUrl(env, s);
  } catch (err) {
    return { outcome: "skipped", reason: (err as Error).message };
  }
  if (!url) {
    return { outcome: "skipped", reason: "no backup connection: set backup.databaseUrlRef (env:NAME or file:/path) to a role that can read the memory schema" };
  }
  let childEnv: Record<string, string>;
  try {
    childEnv = pgEnv(url, env);
  } catch {
    return { outcome: "failed", reason: "the backup connection string is not a valid URL" };
  }
  ensurePrivateDir(s.dir);
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const file = path.join(s.dir, `memory-${stamp}.dump`);
  const tmp = `${file}.partial`;
  const dumped = await exec(pgDump, ["--schema=memory", "--format=custom", "--no-owner", "--no-acl", "--file", tmp], childEnv, 30 * 60_000);
  if (dumped.code !== 0) {
    fs.rmSync(tmp, { force: true });
    const first = dumped.stderr.split("\n").find((l) => l.trim()) ?? "pg_dump failed";
    return { outcome: "failed", reason: first.replace(/password=\S+/gi, "password=***").slice(0, 200) };
  }
  fs.chmodSync(tmp, 0o600);
  let verified = false;
  const pgRestore = findCommand("pg_restore", env);
  if (pgRestore) {
    const listed = await exec(pgRestore, ["--list", tmp], childEnv, 5 * 60_000);
    if (listed.code !== 0) {
      fs.rmSync(tmp, { force: true });
      return { outcome: "failed", reason: "the dump did not pass pg_restore --list" };
    }
    verified = true;
  }
  fs.renameSync(tmp, file);
  const bytes = fs.statSync(file).size;
  const { kept, removed } = rotate(s.dir, s.keep);
  return { outcome: "written", file, bytes, verified, kept, removed };
}
