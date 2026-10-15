/**
 * Memory checks for `mycobrain-doctor` (and `mycobrain-doctor --memory`):
 * config present, database reachable through the gateway login, schema
 * version, every binding's credential accepted, hooks wired per runtime, the
 * worker running, and Ollama reachable with the embedding model.
 *
 * Read-only. Never prints a credential or a password.
 */
import fs from "node:fs";
import path from "node:path";
import { configPath, homeDir, loadConfig, redactUrl, resolveBinding, type Env, type MemoryConfig } from "../config.js";
import { openDb, redactError, type DbHandle } from "../db.js";
import { DEFAULT_EMBED_MODEL, DEFAULT_OLLAMA_URL, type FetchLike } from "../embed.js";
import { workerStatus } from "../worker/worker.js";
import { codexDir, featureState, hookEvent, readFileOrNull, type ReadFile } from "./wiring.js";

export type Status = "ok" | "warn" | "fail";
export interface DoctorRow { status: Status; label: string; detail: string; fix?: string }

export interface MemoryDoctorDeps {
  env: Env;
  read?: ReadFile;
  open?: (url: string) => Promise<DbHandle>;
  fetchImpl?: FetchLike;
  worker?: (env: Env, cfg: MemoryConfig) => Record<string, unknown>;
}

const EVENTS = ["session-start", "prompt", "session-end"];

/** Which of our three hook commands a settings/hooks JSON document carries. */
export function wiredEvents(text: string | null): Set<string> {
  const found = new Set<string>();
  if (!text) return found;
  try {
    const root = JSON.parse(text) as { hooks?: Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>> };
    for (const groups of Object.values(root.hooks ?? {})) {
      for (const g of Array.isArray(groups) ? groups : []) {
        for (const h of g.hooks ?? []) {
          const ev = typeof h.command === "string" ? hookEvent(h.command) : null;
          if (ev) found.add(ev);
        }
      }
    }
  } catch {
    // unreadable: nothing wired
  }
  return found;
}

export async function memoryDoctor(deps: MemoryDoctorDeps): Promise<DoctorRow[]> {
  const env = deps.env;
  const read = deps.read ?? readFileOrNull;
  const rows: DoctorRow[] = [];
  const add = (status: Status, label: string, detail: string, fix?: string) => rows.push({ status, label, detail, fix });
  const file = configPath(env);
  if (!fs.existsSync(file)) {
    add("fail", "Memory config", `none at ${file}`, "Run `mycobrain-setup memory`.");
    return rows;
  }
  let cfg: MemoryConfig;
  try {
    cfg = loadConfig(env);
  } catch (err) {
    add("fail", "Memory config", (err as Error).message);
    return rows;
  }
  add("ok", "Memory config", file);

  // Database and schema, through the gateway login agents use.
  const b = resolveBinding(env, cfg);
  let db: DbHandle | null = null;
  if (!b.databaseUrl) {
    add("fail", "Memory database", "no connection configured", "Run `mycobrain-setup memory` (or `mycobrain-memory init`).");
  } else {
    try {
      db = await (deps.open ?? ((url) => openDb({ url, connectTimeoutMs: 5000, statementTimeoutMs: 5000 })))(b.databaseUrl);
      add("ok", "Memory database", `reachable (${redactUrl(b.databaseUrl)})`);
    } catch (err) {
      add("fail", "Memory database", `cannot connect: ${redactError(err)}`,
        "Is Postgres running? Local Docker: `docker start mycobrain-memory-pg`. Homebrew: `brew services start postgresql@17`.");
    }
  }

  if (db) {
    try {
      try {
        const r = await db.query(`select to_regnamespace('memory') is not null as present,
          to_regprocedure('memory.read_authenticated_history(text,text,uuid,text,integer)') is not null as v11,
          to_regprocedure('memory.owner_principal()') is not null as v08`);
        const row = r.rows[0];
        if (row.v11) add("ok", "Memory schema", "0001-0011 applied");
        else if (row.present) add("warn", "Memory schema", `older than 0011${row.v08 ? "" : " (not generalized: pre-0008)"}`, "Run `mycobrain-memory init` again to bring it up to date.");
        else add("fail", "Memory schema", "not installed in this database", "Run `mycobrain-setup memory`.");
      } catch (err) {
        add("fail", "Memory schema", `could not inspect: ${redactError(err)}`);
      }
      const names = Object.keys(cfg.bindings ?? {});
      if (!names.length) add("fail", "Bindings", "none configured", "Run `mycobrain-setup memory`.");
      for (const name of names) {
        const rb = resolveBinding(env, cfg, name);
        if (!rb.credential || !rb.audience) {
          add("fail", `Binding ${name}`, `credential ${rb.sources.credential}`, "Run `mycobrain-memory init` again; it reissues a lost credential.");
          continue;
        }
        try {
          await db.query("select memory.read_authenticated_catalog($1, $2)", [rb.credential, rb.audience]);
          add("ok", `Binding ${name}`, `credential accepted (audience ${rb.audience})`);
        } catch (err) {
          add("fail", `Binding ${name}`, `credential refused: ${redactError(err)}`, "Run `mycobrain-memory init` again; it reissues a credential that no longer works.");
        }
      }
    } finally {
      await db.close();
    }
  }

  // Hooks, per hook-capable runtime that has a binding.
  const home = homeDir(env);
  const w = { home, codexHome: env.CODEX_HOME };
  for (const runtime of ["claude-code", "codex"] as const) {
    if (!cfg.bindings?.[runtime]) continue;
    const hooks = runtime === "claude-code" ? path.join(home, ".claude", "settings.json") : path.join(codexDir(w), "hooks.json");
    const wired = wiredEvents(read(hooks));
    const missing = EVENTS.filter((e) => !wired.has(e));
    if (!missing.length) add("ok", `Hooks ${runtime}`, `session-start, prompt, session-end in ${hooks}`);
    else add("warn", `Hooks ${runtime}`, `missing ${missing.join(", ")} in ${hooks}`, "Run `mycobrain-setup memory` (or `mycobrain-memory hooks print`).");
    if (runtime === "codex") {
      const state = featureState(read(path.join(codexDir(w), "config.toml")));
      if (state === "true") add("ok", "Codex hooks feature", "[features] hooks = true");
      else if (state === "unmanaged") add("warn", "Codex hooks feature", "set inline in config.toml; check it enables hooks");
      else add("warn", "Codex hooks feature", "off: Codex will not run the hooks", "Add `hooks = true` under `[features]` in ~/.codex/config.toml.");
    }
  }

  // Worker.
  try {
    const st = (deps.worker ?? workerStatus)(env, cfg);
    if (st.running) add("ok", "Memory worker", `running (pid ${st.pid}, heartbeat ${st.heartbeat_at ?? "pending"}, harvest ${st.harvest_provider})`);
    else add("warn", "Memory worker", `not running${st.heartbeat_at ? ` (last heartbeat ${st.heartbeat_at})` : ""}`,
      "Run `mycobrain-memory service install`, or `mycobrain-memory worker` in a terminal.");
  } catch (err) {
    add("warn", "Memory worker", `status unavailable: ${(err as Error).message}`);
  }

  // Embeddings.
  const provider = cfg.embed?.provider ?? "ollama";
  if (provider === "none") {
    add("warn", "Memory embeddings", "off (recall matches words only)", "Install Ollama and `ollama pull nomic-embed-text`, then `mycobrain-memory config set embed.provider ollama`.");
  } else if (provider === "openai") {
    add("ok", "Memory embeddings", "openai (stored facts); per-prompt recall still uses Ollama when it runs");
  } else {
    const base = (cfg.embed?.url || cfg.ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
    const model = cfg.embed?.model || cfg.embedModel || DEFAULT_EMBED_MODEL;
    const ollama = await ollamaTags(base, deps.fetchImpl);
    if (!ollama) add("warn", "Memory embeddings", `Ollama not reachable at ${base}: recall matches words only`, "Install Ollama (https://ollama.com), start it, then `ollama pull nomic-embed-text`.");
    else if (!ollama.some((m) => m === model || m.startsWith(`${model}:`))) add("warn", "Memory embeddings", `Ollama is up but ${model} is not pulled`, `Run \`ollama pull ${model}\`.`);
    else add("ok", "Memory embeddings", `Ollama ${model} at ${base}`);
  }
  return rows;
}

/** Model names from Ollama's /api/tags, or null when it does not answer. */
export async function ollamaTags(base: string, fetchImpl?: FetchLike): Promise<string[] | null> {
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const res = await doFetch(`${base.replace(/\/+$/, "")}/api/tags`, { method: "GET", signal: controller.signal });
    if (!res.ok) return null;
    const body = (await res.json()) as { models?: Array<{ name?: string; model?: string }> };
    return (body.models ?? []).map((m) => String(m.name ?? m.model ?? "")).filter(Boolean);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function renderRows(rows: DoctorRow[]): string[] {
  const mark = (s: Status) => (s === "ok" ? "ok  " : s === "warn" ? "warn" : "FAIL");
  const out: string[] = [];
  for (const r of rows) {
    out.push(`  ${mark(r.status)}  ${r.label.padEnd(20)} ${r.detail}`);
    if (r.fix && r.status !== "ok") out.push(`        -> ${r.fix}`);
  }
  return out;
}
