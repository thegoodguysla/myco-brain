/**
 * Shared plumbing for commands and hooks: the I/O seam (so tests can drive
 * everything in-process), opening a gateway connection from config, and the
 * house/entity catalog with its local cache.
 */
import fs from "node:fs";
import path from "node:path";
import {
  connectTimeoutMs, loadConfig, resolveBinding, stateDir, statementTimeoutMs,
  type Env, type MemoryConfig, type ResolvedBinding,
} from "./config.js";
import { openDb, type DbHandle } from "./db.js";
import type { FetchLike } from "./embed.js";
import { writeAtomic } from "./files.js";
import { loadCatalog, type Catalog, type Creds } from "./gateway.js";

export interface Io {
  env: Env;
  out(text: string): void;
  err(text: string): void;
  readStdin(): Promise<string>;
  fetchImpl?: FetchLike;
  /**
   * Asks one question and returns the answer (interactive commands only).
   * Absent when there is nobody to ask; such commands then need their flags.
   */
  prompt?: (question: string) => Promise<string>;
  /** Ends the process; injectable so tests can observe a hook's watchdog. */
  exit?: (code: number) => void;
}

export const EXIT = { OK: 0, FAIL: 1, USAGE: 2, OUTBOX_UNAVAILABLE: 3, QUEUED: 75 } as const;

/** The store cannot be used from here: not configured, or not reachable. */
export class MemoryUnavailable extends Error {}

export interface Session {
  cfg: MemoryConfig;
  binding: ResolvedBinding;
  creds: Creds;
  url: string;
}

/** Everything needed to talk to the gateway, or a MemoryUnavailable saying what is missing. */
export function resolveSession(io: Io, asFlag?: string): Session {
  const cfg = loadConfig(io.env);
  const binding = resolveBinding(io.env, cfg, asFlag);
  const missing: string[] = [];
  if (!binding.databaseUrl) missing.push("database URL (MEMORY_DATABASE_URL or databaseUrl in the config)");
  if (!binding.audience) missing.push(`audience for binding "${binding.binding}"`);
  if (!binding.credential) missing.push(`credential for binding "${binding.binding}"`);
  if (missing.length) throw new MemoryUnavailable(`not configured: missing ${missing.join(", ")}`);
  return {
    cfg, binding,
    creds: { credential: binding.credential as string, audience: binding.audience as string },
    url: binding.databaseUrl as string,
  };
}

export async function connect(io: Io, s: Session, mode: "hook" | "cli"): Promise<DbHandle> {
  return openDb({
    url: s.url,
    connectTimeoutMs: connectTimeoutMs(io.env, s.cfg, mode === "hook" ? 3000 : 10_000),
    statementTimeoutMs: statementTimeoutMs(io.env, s.cfg, mode === "hook" ? 1500 : 15_000),
    retryConnect: mode === "cli" && io.env.MYCOBRAIN_MEMORY_NO_RETRY !== "1",
  });
}

function cachePath(io: Io, s: Session): string {
  const safe = s.binding.binding.replace(/[^A-Za-z0-9_.-]/g, "_");
  return path.join(stateDir(io.env, s.cfg), `catalog-${safe}.json`);
}

/** Template entries from the config, added to whatever the database reports. */
export function mergeCatalog(cat: Catalog, cfg: MemoryConfig): Catalog {
  // The store's own list is complete for this binding; adding names would only
  // show a scoped agent houses its writes are refused in.
  if (cat.exact) return { ...cat, houses: [...cat.houses].sort(), entities: [...cat.entities].sort((a, b) => a.localeCompare(b)) };
  const houses = new Set(cat.houses);
  for (const h of cfg.houses ?? []) houses.add(typeof h === "string" ? h : h.slug);
  if (cfg.primaryHouse) houses.add(cfg.primaryHouse);
  houses.add("unassigned");
  const entities = new Set(cat.entities);
  for (const e of cfg.entities ?? []) entities.add(e);
  return {
    ...cat,
    houses: [...houses].sort(),
    entities: [...entities].sort((a, b) => a.localeCompare(b)),
  };
}

export async function liveCatalog(io: Io, s: Session, db: DbHandle, pages = 5): Promise<Catalog> {
  const cat = await loadCatalog(db, s.creds, pages);
  try {
    writeAtomic(cachePath(io, s), JSON.stringify(cat) + "\n");
  } catch {
    // A cache is a convenience; failing to write one changes nothing.
  }
  return mergeCatalog(cat, s.cfg);
}

export function cachedCatalog(io: Io, s: Session): Catalog {
  try {
    const cat = JSON.parse(fs.readFileSync(cachePath(io, s), "utf8")) as Catalog;
    return mergeCatalog({ ...cat, source: "cache" }, s.cfg);
  } catch {
    return mergeCatalog({ owner: null, houses: [], entities: [], source: "config" }, s.cfg);
  }
}

export function ownerName(cfg: MemoryConfig, cat: Catalog): string | null {
  return cfg.ownerName || cat.ownerDisplayName || cat.owner || null;
}

/** Exits a hook cleanly once its time budget is spent, whatever is still pending. */
export function watchdog(ms: number, onExpire: () => void): () => void {
  const timer = setTimeout(onExpire, ms);
  return () => clearTimeout(timer);
}
