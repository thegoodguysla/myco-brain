/**
 * `mycobrain-setup memory` end to end against a throwaway cluster:
 *
 *   MYCOBRAIN_INIT_E2E_SUPERUSER_URL=postgresql://postgres@127.0.0.1:<port>/postgres \
 *     npm run test:e2e:memory-cli
 *
 * Two installs, each into a temporary HOME:
 *   - local: the cluster is "detected" on --local-port as a passwordless
 *     superuser with pgvector, exactly as a Homebrew or Postgres.app server is;
 *   - Supabase-style: a non-superuser login that bypasses RLS and creates
 *     roles, on a database it owns, with pgcrypto and vector already in the
 *     schema `extensions`, passed as a connection-string reference.
 * Each runs the real init, writes real hook and MCP config into the temporary
 * HOME, runs the real self-check (health, write, recall, supersede) and the
 * memory doctor, then uninstalls. Docker, Ollama, the claude CLI and the
 * service manager are fakes. Databases are named init_test_*_setup* and are
 * dropped with their roles afterwards.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import type { Env } from "../config.js";
import type { Io } from "../context.js";
import { run } from "../main.js";
import { realProbePostgres, type CommandResult } from "./database.js";
import { memoryDoctor, wiredEvents } from "./doctor.js";
import { runMemorySetup, type SetupDeps } from "./setup.js";
import { featureState, loadManifest, readFileOrNull } from "./wiring.js";

const SUPER = process.env.MYCOBRAIN_INIT_E2E_SUPERUSER_URL;
const enabled = Boolean(SUPER);
if (enabled && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(SUPER as string).hostname)) {
  throw new Error("MYCOBRAIN_INIT_E2E_SUPERUSER_URL must point at a local throwaway cluster");
}
const PORT = enabled ? Number(new URL(SUPER as string).port || 5432) : 0;
if (PORT === 54331) throw new Error("refusing port 54331");

const STAMP = `init_test_${Date.now().toString(36)}_setup`;
const created: { dbs: string[]; roles: string[] } = { dbs: [], roles: [] };

function url(db: string, user?: string): string {
  const u = new URL(SUPER as string);
  u.pathname = `/${db}`;
  if (user) {
    u.username = user;
    u.password = "";
  }
  return u.toString();
}

async function superQuery(sql: string, db = "postgres"): Promise<pg.QueryResult> {
  const client = new pg.Client({ connectionString: url(db) });
  await client.connect();
  try {
    return await client.query(sql);
  } finally {
    await client.end();
  }
}

afterAll(async () => {
  if (!enabled) return;
  for (const db of created.dbs) await superQuery(`drop database if exists "${db}" with (force)`).catch(() => undefined);
  const ordered = [...created.roles].sort((a, b) => Number(b.endsWith("_service")) - Number(a.endsWith("_service")));
  for (const role of ordered) await superQuery(`drop role if exists "${role}"`).catch(() => undefined);
});

function tempEnv(extra: Env = {}): Env & { HOME: string; MYCOBRAIN_MEMORY_CONFIG: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-setup-e2e-"));
  return {
    HOME: home,
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, ".config", "mycobrain", "memory.json"),
    MYCOBRAIN_STATE_DIR: path.join(home, "state"),
    MYCOBRAIN_MEMORY_NO_RETRY: "1",
    ...extra,
  };
}

interface E2eIo extends Io { lines: string[]; errs: string[] }

function makeIo(env: Env): E2eIo {
  const lines: string[] = [];
  const errs: string[] = [];
  return {
    env, lines, errs,
    out: (t) => { lines.push(t); },
    err: (t) => { errs.push(t); },
    readStdin: async () => "",
    exit: () => undefined,
    // No Ollama here: health and the doctor see an embedder that does not answer.
    fetchImpl: async () => { throw new Error("no Ollama in e2e"); },
  };
}

function deps(io: E2eIo, services: string[]): SetupDeps {
  return {
    io,
    platform: "darwin",
    now: () => new Date(),
    read: readFileOrNull,
    which: () => null, // no docker, claude, codex or ollama on this PATH
    run: (): CommandResult => ({ status: 1, stdout: "", stderr: "not available in e2e" }),
    probePostgres: realProbePostgres,
    portFree: async () => false,
    sleep: async () => undefined,
    osUser: () => `${STAMP}_nobody`, // not a role on the cluster: detection falls through to postgres
    cli: run,
    installService: async () => { services.push("install"); return 0; },
    uninstallService: async () => { services.push("uninstall"); return 0; },
    ollamaPull: () => 1,
    commands: () => ({ hook: "mycobrain-memory", mcp: { command: "npx", args: ["-y", "@mycobrain/mcp-server"] }, onPath: true }),
  };
}

function secretsIn(env: { MYCOBRAIN_MEMORY_CONFIG: string }): string[] {
  const dir = path.join(path.dirname(env.MYCOBRAIN_MEMORY_CONFIG), "credentials");
  const out: string[] = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const value = fs.readFileSync(path.join(dir, f), "utf8").trim();
    if (f.endsWith(".credential")) out.push(value);
    if (f === "memory-service.url") out.push(decodeURIComponent(new URL(value).password));
  }
  return out;
}

describe.skipIf(!enabled)("mycobrain-setup memory end to end", () => {
  it("local: detected server, init, wiring, self-check, doctor, uninstall", async () => {
    const db = `${STAMP}_local`;
    created.dbs.push(db);
    created.roles.push(`${db}_owner`, `${db}_service`);
    const env = tempEnv();
    const settings = path.join(env.HOME, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    const original = JSON.stringify({ model: "opus", hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }] } }, null, 2) + "\n";
    fs.writeFileSync(settings, original);
    const io = makeIo(env);
    const services: string[] = [];
    const code = await runMemorySetup(deps(io, services), [
      "--yes", "--local-port", String(PORT), "--database-name", db,
      "--business", "Verdant Grove Landscape Architecture", "--owner", "rosa", "--owner-name", "Rosa",
      "--template", "architecture-firm", "--house", "maple-street-hoa=Maple Street HOA",
      "--runtimes", "claude-code,codex,cursor",
    ]);
    const text = io.lines.join("\n");
    expect(io.errs.join("\n")).toBe("");
    expect(code).toBe(0);
    expect(text).toContain(`Found Postgres`);
    expect(text).toContain(`on 127.0.0.1:${PORT} (superuser postgres, pgvector available)`);
    expect(text).toContain("done   apply memory schema 0001-0011");
    expect(text).toContain("done   provision binding cursor");
    expect(text).toContain("health: ok");
    expect(text).toContain("write: ok");
    expect(text).toContain("recall: ok");
    expect(text).toContain("cleanup: the check fact is superseded");
    expect(text).toContain("Harvest provider: none");
    expect(services).toEqual(["install"]);
    for (const s of secretsIn(env)) expect(text).not.toContain(s);

    // Real files in the temporary HOME: hooks, the Codex feature, MCP entries naming files.
    expect(wiredEvents(fs.readFileSync(settings, "utf8")).size).toBe(3);
    expect(JSON.parse(fs.readFileSync(settings, "utf8")).hooks.PreToolUse[0].hooks[0].command).toBe("guard.sh");
    expect(featureState(fs.readFileSync(path.join(env.HOME, ".codex", "config.toml"), "utf8"))).toBe("true");
    const cursor = JSON.parse(fs.readFileSync(path.join(env.HOME, ".cursor", "mcp.json"), "utf8")).mcpServers["myco-memory"];
    expect(cursor.env.MEMORY_GATEWAY_AUDIENCE).toBe("mcp.cursor");
    expect(fs.readFileSync(cursor.env.MEMORY_GATEWAY_CREDENTIAL_FILE, "utf8").trim().length).toBeGreaterThan(30);

    // The hook the settings file names works against the new store.
    const banner = makeIo(env);
    await run(["hook", "session-start", "--as", "claude-code"], { ...banner, readStdin: async () => "{}" });
    expect(banner.lines.join("\n")).toContain("Worth remembering for Verdant Grove Landscape Architecture");

    // Exactly one current setup-check record, and it says it passed.
    const check = makeIo(env);
    await run(["recall", "--as", "codex", "-q", "setup check mycobrain-setup", "--no-semantic", "--format", "json"], check);
    const results = JSON.parse(check.lines.join("\n")).results as Array<{ content: string; assertion_id: string }>;
    const checks = results.filter((r) => r.content.includes("mycobrain-setup"));
    expect(checks).toHaveLength(1);
    expect(checks[0].content).toContain("Setup check passed (safe to ignore)");
    expect(loadManifest(path.dirname(env.MYCOBRAIN_MEMORY_CONFIG)).selfCheckId).toBe(checks[0].assertion_id);

    // Doctor: config, database, schema, every binding.
    const rows = await memoryDoctor({ env, fetchImpl: io.fetchImpl });
    const by = Object.fromEntries(rows.map((r) => [r.label, r.status]));
    expect(by).toMatchObject({
      "Memory config": "ok", "Memory database": "ok", "Memory schema": "ok",
      "Binding claude-code": "ok", "Binding codex": "ok", "Binding cursor": "ok",
      "Hooks claude-code": "ok", "Hooks codex": "ok", "Codex hooks feature": "ok",
      "Memory worker": "warn", "Memory embeddings": "warn",
    });

    // Run again: nothing to wire, and the self-check replaces the last record.
    const again = makeIo(env);
    expect(await runMemorySetup(deps(again, services), [
      "--yes", "--local-port", String(PORT), "--database-name", db, "--business", "Verdant Grove Landscape Architecture",
      "--owner", "rosa", "--template", "architecture-firm", "--runtimes", "claude-code,codex,cursor", "--no-service",
    ])).toBe(0);
    expect(again.lines.join("\n")).toContain("Using the local Postgres from the last setup");
    expect(again.lines.join("\n")).toContain("Already wired");
    const check2 = makeIo(env);
    await run(["recall", "--as", "codex", "-q", "setup check mycobrain-setup", "--no-semantic", "--format", "json"], check2);
    expect((JSON.parse(check2.lines.join("\n")).results as Array<{ content: string }>).filter((r) => r.content.includes("mycobrain-setup"))).toHaveLength(1);

    // Uninstall: the user's settings come back byte for byte; created files are gone.
    const un = makeIo(env);
    expect(await runMemorySetup(deps(un, services), ["--uninstall", "--yes"])).toBe(0);
    expect(fs.readFileSync(settings, "utf8")).toBe(original);
    expect(fs.existsSync(path.join(env.HOME, ".codex", "config.toml"))).toBe(false);
    expect(fs.existsSync(path.join(env.HOME, ".cursor", "mcp.json"))).toBe(false);
    expect(services).toEqual(["install", "uninstall"]);
  });

  it("Supabase-style: a non-superuser login with extensions already in `extensions`", async () => {
    const db = `${STAMP}_cloud`;
    const admin = `${db}_admin`;
    created.dbs.push(db);
    created.roles.push(`${db}_service`, admin);
    await superQuery(`create role "${admin}" login nosuperuser createrole bypassrls`);
    await superQuery(`create database "${db}" owner "${admin}"`);
    await superQuery("create schema extensions; create extension pgcrypto with schema extensions; create extension vector with schema extensions; grant usage on schema extensions to public", db);
    // A fresh managed database: the admin creates memory_gateway and administers it.
    // On this shared cluster the role already exists, so grant what creating it would give.
    await superQuery(`grant memory_gateway to "${admin}" with admin option`).catch(() => undefined);
    const env = tempEnv({ SETUP_CLOUD_URL: url(db, admin) });
    const io = makeIo(env);
    const services: string[] = [];
    const code = await runMemorySetup(deps(io, services), [
      "--yes", "--database", "url", "--database-url-ref", "env:SETUP_CLOUD_URL",
      "--business", "Lark Advisory", "--owner", "jo", "--template", "solo-consultant", "--runtimes", "claude-code",
      "--no-service", "--no-ollama",
    ]);
    const text = io.lines.join("\n");
    expect(io.errs.join("\n")).toBe("");
    expect(code).toBe(0);
    expect(text).toContain("Memory will live in: hosted Postgres at 127.0.0.1");
    expect(text).toContain("skip   extensions already live in schema extensions");
    expect(text).toContain(`${admin} will own the memory schema`);
    expect(text).toContain("recall: ok");
    expect(services).toEqual([]);
    const owner = await superQuery("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'memory'", db);
    expect(owner.rows[0].owner).toBe(admin);
    // The gateway login agents use is a plain member of memory_gateway.
    const role = await superQuery(`select rolsuper, rolbypassrls from pg_roles where rolname = '${db}_service'`);
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    // A new terminal, without SETUP_CLOUD_URL exported: admin commands still work.
    const { SETUP_CLOUD_URL: _gone, ...fresh } = env;
    void _gone;
    const cfgText = fs.readFileSync(env.MYCOBRAIN_MEMORY_CONFIG, "utf8");
    expect(JSON.parse(cfgText).adminDatabaseUrlRef).toMatch(/^file:.*database-admin\.url$/);
    expect(cfgText).not.toContain("SETUP_CLOUD_URL");
    const house = makeIo(fresh);
    expect(await run(["house", "add", "brightline", "Brightline Co"], house)).toBe(0);
    expect(house.lines.join("\n")).toContain("added house brightline");
  });
});
