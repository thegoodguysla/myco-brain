/**
 * `mycobrain-memory init`: from an empty Postgres database to a working memory
 * for one business.
 *
 *   1. Check the database: pgvector and pgcrypto available, who we are
 *      connected as, and whether a memory store is already there.
 *   2. Place the extensions (0000_extensions.sql, superuser). On managed
 *      Postgres where the login is not a superuser (Supabase, Neon...), use the
 *      extensions already in the `extensions` schema, or try to create them
 *      there, and explain what to do when that is not allowed.
 *   3. The schema owner: a dedicated no-login role that bypasses row-level
 *      security when we hold a superuser connection, otherwise the login
 *      itself (it must bypass RLS, as Supabase's `postgres` does).
 *   4. Apply 0001-0011 as that owner.
 *   5. Bootstrap the business with the template's houses, plus the business
 *      itself as an entity in its own house.
 *   6. The gateway login: a non-superuser member of memory_gateway with a
 *      random password, kept only in a 0600 file under the config directory.
 *   7. One agent binding per runtime (claude-code, codex), each with read and
 *      write at `internal` for the owner's facts, and its credential in a 0600
 *      file.
 *   8. The config file, holding references to those files, never the secrets.
 *
 * Re-running is safe: an initialized store is detected, and only missing
 * houses, bindings, grants or local credential files are added. A different
 * business or owner on an initialized store is refused. `--dry-run` connects
 * read-only, prints the plan and writes nothing, locally or in the database.
 * Nothing secret is ever printed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  addEntity, addHouses, credentialHint, databaseName, houseSlugs, instanceInfo, loginName, openAdmin, parseHouse, quoteIdent, resolveUrlRef, slugify,
  withDatabase, withLogin,
  type HouseSpec, type InstanceInfo,
} from "./admin.js";
import { parseArgs, UsageError } from "./args.js";
import { configPath, loadConfig, saveConfig, type Env, type MemoryConfig } from "./config.js";
import { EXIT, type Io } from "./context.js";
import { redactError, type DbHandle, type Queryable } from "./db.js";
import { cmdTemplateInterview } from "./interview.js";
import { builtinTemplateIds, loadTemplate, schemaDir, type MemoryTemplate } from "./templates.js";

export const RUNTIMES = ["claude-code", "codex"] as const;
const PRINCIPAL = /^[a-z][a-z0-9_-]{1,62}$/;
const OWNER_FILES = [
  "0001_canonical.sql", "0002_gateway_api.sql", "0003_read_api.sql", "0004_write_api.sql",
  "0005_semantic_recall.sql", "0006_derived_layer.sql", "0007_dream_merge.sql",
];
const UPGRADE_FILE = "0008_generalize_instance.sql";
const TAIL_FILES = ["0009_generic_source_kinds.sql", "0010_catalog_read.sql", "0011_history_read.sql"];

export interface InitPlan {
  databaseUrlRef: string;
  superuserUrlRef?: string;
  business: string;
  tenantSlug: string;
  owner: string;
  ownerName: string;
  template: MemoryTemplate;
  templatePath: string | null;
  houses: HouseSpec[];
  runtimes: string[];
  ownerRole?: string;
  serviceRole?: string;
  dryRun: boolean;
  /** False when a caller (mycobrain-setup memory) prints its own next steps. */
  nextSteps: boolean;
}

// ── small helpers ─────────────────────────────────────────────────────────

/** Random secret, URL safe. */
export function secret(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/**
 * A SCRAM-SHA-256 verifier for CREATE/ALTER ROLE ... PASSWORD, computed here so
 * the password itself never reaches the server's statement log.
 */
export function scramVerifier(password: string, iterations = 4096): string {
  const salt = crypto.randomBytes(16);
  const salted = crypto.pbkdf2Sync(password, salt, iterations, 32, "sha256");
  const clientKey = crypto.createHmac("sha256", salted).update("Client Key").digest();
  const storedKey = crypto.createHash("sha256").update(clientKey).digest();
  const serverKey = crypto.createHmac("sha256", salted).update("Server Key").digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString("base64")}$${storedKey.toString("base64")}:${serverKey.toString("base64")}`;
}

function literal(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** A role name derived from the database: <db>_owner, <db>_service. */
export function roleFor(db: string, suffix: string): string {
  const base = db.toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^[^a-z]+/, "") || "mycobrain_memory";
  return `${base.slice(0, 63 - suffix.length - 1)}_${suffix}`;
}

/** Write a secret: 0600 file, 0700 directory. */
export function writeSecretFile(file: string, value: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, value + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function readSecretFile(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

export function configDir(env: Env): string {
  return path.dirname(configPath(env));
}

export function credentialFile(env: Env, runtime: string): string {
  return path.join(configDir(env), "credentials", `${runtime}.credential`);
}

export function serviceUrlFile(env: Env): string {
  return path.join(configDir(env), "credentials", "memory-service.url");
}

function sqlFile(name: string): string {
  return fs.readFileSync(path.join(schemaDir(), name), "utf8");
}

// ── inspection ────────────────────────────────────────────────────────────

export interface DbState {
  user: string;
  database: string;
  superuser: boolean;
  bypassRls: boolean;
  createRole: boolean;
  available: Set<string>;
  /** extension -> schema it is installed in. */
  installed: Map<string, string>;
  hasMemory: boolean;
  complete: boolean;
  instance: InstanceInfo | null;
}

export async function inspect(db: Queryable): Promise<DbState> {
  const res = await db.query(`
    select current_user as usr, current_database() as dbname, role.rolsuper, role.rolbypassrls, role.rolcreaterole,
           to_regnamespace('memory') is not null as has_memory,
           to_regprocedure('memory.read_authenticated_history(text,text,uuid,text,integer)') is not null as complete
      from pg_roles role where role.rolname = current_user`);
  const row = res.rows[0];
  const avail = await db.query("select name from pg_available_extensions where name in ('vector', 'pgcrypto')");
  const inst = await db.query(`
    select extension.extname, namespace.nspname
      from pg_extension extension join pg_namespace namespace on namespace.oid = extension.extnamespace
     where extension.extname in ('vector', 'pgcrypto')`);
  const state: DbState = {
    user: row.usr, database: row.dbname, superuser: row.rolsuper, bypassRls: row.rolbypassrls, createRole: row.rolcreaterole,
    available: new Set(avail.rows.map((r) => String(r.name))),
    installed: new Map(inst.rows.map((r) => [String(r.extname), String(r.nspname)])),
    hasMemory: row.has_memory, complete: row.complete, instance: null,
  };
  if (state.hasMemory) {
    try {
      state.instance = await instanceInfo(db);
    } catch {
      state.instance = null;
    }
  }
  return state;
}

function extensionsPlaced(s: DbState): boolean {
  return s.installed.get("vector") === "extensions" && s.installed.get("pgcrypto") === "extensions";
}

async function roleExists(db: Queryable, role: string): Promise<boolean> {
  const res = await db.query("select 1 from pg_roles where rolname = $1", [role]);
  return res.rows.length > 0;
}

// ── the plan: flags first, questions for whatever is missing ─────────────

async function ask(io: Io, question: string, fallback?: string): Promise<string> {
  if (!io.prompt) return fallback ?? "";
  const answer = await io.prompt(fallback ? `${question} [${fallback}]: ` : `${question}: `);
  return answer || fallback || "";
}

export async function buildPlan(io: Io, argv: string[]): Promise<InitPlan | null> {
  const a = parseArgs(argv, {
    values: ["database-url-ref", "superuser-url-ref", "business", "owner", "owner-name", "template", "runtime",
      "owner-role", "service-role"],
    multi: ["house"],
    switches: ["yes", "dry-run", "no-next-steps"],
    aliases: { y: "yes" },
  });
  const interactive = !a.switches.has("yes") && Boolean(io.prompt);
  const need = (flag: string, value: string): string => {
    if (!value) throw new UsageError(`init needs --${flag}${interactive ? "" : " (or run it without --yes to be asked)"}`);
    return value;
  };

  let databaseUrlRef = a.flags["database-url-ref"] ?? "";
  if (!databaseUrlRef && interactive) {
    io.err("Where should memory live? Give a reference to a connection string, not the string itself:");
    io.err("  env:NAME (an environment variable) or file:/path (a file holding it).");
    databaseUrlRef = await ask(io, "Database URL reference", "env:MYCOBRAIN_DATABASE_URL");
  }
  need("database-url-ref", databaseUrlRef);
  for (const [flag, ref] of [["database-url-ref", databaseUrlRef], ["superuser-url-ref", a.flags["superuser-url-ref"]]] as const) {
    if (ref && !/^(env|file):./.test(ref)) {
      throw new UsageError(`--${flag} must be env:NAME or file:/path; a connection string is never passed on the command line`);
    }
  }
  let superuserUrlRef: string | undefined = a.flags["superuser-url-ref"];
  if (superuserUrlRef === undefined && interactive) {
    superuserUrlRef = await ask(io, "Superuser URL reference, if the login above is not one (Enter to skip)") || undefined;
  }

  let business = a.flags.business ?? "";
  if (!business && interactive) business = await ask(io, "Business name (e.g. Verdant Grove Landscape Architecture)");
  business = need("business", business.trim());
  const tenantSlug = slugify(business);
  if (tenantSlug.length < 2) throw new UsageError("--business must contain at least two letters or digits");

  let ownerName = a.flags["owner-name"] ?? "";
  if (!ownerName && interactive) ownerName = await ask(io, "Your name, as agents should refer to you");
  let owner = a.flags.owner ?? "";
  if (!owner && interactive) owner = await ask(io, "Your id in memory (lowercase)", slugify(ownerName.split(/\s+/)[0] ?? "") || undefined);
  owner = need("owner", owner.trim().toLowerCase());
  if (!PRINCIPAL.test(owner)) throw new UsageError("--owner must be a lowercase id (letters, digits, - or _), starting with a letter");
  // Left empty when not given: an initialized store keeps the name it has.
  ownerName = ownerName.trim();

  let templateRef = a.flags.template ?? "";
  if (!templateRef && interactive) {
    io.err(`Templates: ${builtinTemplateIds().join(", ")} (or a path to a template JSON file).`);
    templateRef = await ask(io, "Template", "agency");
  }
  templateRef = need("template", templateRef);
  let loaded = loadTemplate(templateRef, io.env.HOME);
  if (loaded.template.interview && interactive && !a.switches.has("dry-run")) {
    io.err("The custom template starts with five questions about the business.");
    const out = path.join(configDir(io.env), "templates", `${tenantSlug}.json`);
    const code = await cmdTemplateInterview(io, ["--business", business, "--out", out]);
    if (code !== EXIT.OK) return null;
    loaded = loadTemplate(out);
  }

  const houses: HouseSpec[] = [{ slug: tenantSlug, display_name: business }];
  let extra = a.lists.house ?? [];
  if (!extra.length && interactive && loaded.template.houseStrategy === "per_client") {
    const answer = await ask(io, "Client houses to create now, comma separated slugs (Enter to add them later)");
    extra = answer.split(",").map((s) => s.trim()).filter(Boolean);
  }
  for (const h of extra) {
    const spec = parseHouse(h);
    if (!houses.some((x) => x.slug === spec.slug)) houses.push(spec);
  }

  let runtimeArg = a.flags.runtime ?? "";
  if (!runtimeArg && interactive) runtimeArg = await ask(io, "Agent runtimes to connect (claude-code, codex)", "claude-code");
  const runtimes = [...new Set((runtimeArg || "claude-code").split(",").map((r) => r.trim()).filter(Boolean))];
  for (const r of runtimes) {
    if (!PRINCIPAL.test(r)) throw new UsageError(`runtime ${JSON.stringify(r)} must be a lowercase id`);
    if (r === owner) throw new UsageError(`runtime ${r} cannot share the owner's id`);
  }

  for (const [flag, value] of [["owner-role", a.flags["owner-role"]], ["service-role", a.flags["service-role"]]] as const) {
    if (value && !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new UsageError(`--${flag} must be a lowercase role name`);
  }

  return {
    databaseUrlRef, superuserUrlRef, business, tenantSlug, owner, ownerName,
    template: loaded.template, templatePath: loaded.path, houses, runtimes,
    ownerRole: a.flags["owner-role"], serviceRole: a.flags["service-role"],
    dryRun: a.switches.has("dry-run"),
    nextSteps: !a.switches.has("no-next-steps"),
  };
}

function describePlan(p: InitPlan, env: Env): string[] {
  return [
    `Business:  ${p.business} (tenant ${p.tenantSlug})`,
    `Owner:     ${p.ownerName ? `${p.ownerName} (${p.owner})` : p.owner}`,
    `Template:  ${p.template.label} (${p.templatePath ?? p.template.id})`,
    `Houses:    ${p.houses.map((h) => h.slug).join(", ")}, unassigned`,
    `Runtimes:  ${p.runtimes.join(", ")}`,
    `Config:    ${configPath(env)}`,
  ];
}

// ── the run ───────────────────────────────────────────────────────────────

class Steps {
  constructor(private io: Io, private dry: boolean) {}
  done(text: string) { this.io.out(`  ${this.dry ? "would" : "done "}  ${text}`); }
  skip(text: string) { this.io.out(`  skip   ${text}`); }
  note(text: string) { this.io.out(`         ${text}`); }
}

async function connectTarget(io: Io, p: InitPlan, steps: Steps): Promise<{ db: DbHandle; url: string; adminRef: string; isSuperConn: boolean }> {
  const target = resolveUrlRef(p.databaseUrlRef, io.env, "--database-url-ref");
  const dbName = databaseName(target);
  if (p.superuserUrlRef) {
    const superUrl = resolveUrlRef(p.superuserUrlRef, io.env, "--superuser-url-ref");
    const onTarget = withDatabase(superUrl, dbName);
    try {
      return { db: await openAdmin(onTarget, null, 120_000), url: target, adminRef: p.superuserUrlRef, isSuperConn: true };
    } catch (err) {
      if ((err as { code?: string }).code !== "3D000") throw err;
      // The database does not exist yet: create it from the superuser's own database.
      if (p.dryRun) {
        steps.done(`create database ${dbName}`);
        throw new DryRunStop(`database ${dbName} does not exist yet; the remaining steps run once it does`);
      }
      const maintUrl = databaseName(superUrl) === dbName ? withDatabase(superUrl, "postgres") : superUrl;
      const maint = await openAdmin(maintUrl, null, 60_000);
      try {
        await maint.query(`create database ${quoteIdent(dbName)}`);
      } finally {
        await maint.close();
      }
      steps.done(`create database ${dbName}`);
      return { db: await openAdmin(onTarget, null, 120_000), url: target, adminRef: p.superuserUrlRef, isSuperConn: true };
    }
  }
  return { db: await openAdmin(target, null, 120_000), url: target, adminRef: p.databaseUrlRef, isSuperConn: false };
}

class DryRunStop extends Error {}

export async function cmdInit(io: Io, argv: string[]): Promise<number> {
  const plan = await buildPlan(io, argv);
  if (!plan) return EXIT.FAIL;
  io.out(plan.dryRun ? "mycobrain-memory init (dry run: nothing is written)" : "mycobrain-memory init");
  for (const line of describePlan(plan, io.env)) io.out(`  ${line}`);
  if (!plan.dryRun && io.prompt && !argv.includes("--yes") && !argv.includes("-y")) {
    const go = (await io.prompt("Proceed? [Y/n]: ")).toLowerCase();
    if (go && !go.startsWith("y")) {
      io.out("Nothing was changed.");
      return EXIT.OK;
    }
  }
  io.out("");
  const steps = new Steps(io, plan.dryRun);
  let conn: Awaited<ReturnType<typeof connectTarget>>;
  try {
    conn = await connectTarget(io, plan, steps);
  } catch (err) {
    if (err instanceof DryRunStop) {
      steps.note(err.message);
      return EXIT.OK;
    }
    if (err instanceof UsageError) throw err;
    io.err(`init: cannot connect: ${redactError(err)}`);
    return EXIT.FAIL;
  }
  try {
    return await runInit(io, plan, conn.db, conn.url, conn.adminRef, steps);
  } catch (err) {
    if (err instanceof UsageError || err instanceof InitRefused) {
      io.err(`init: ${err.message}`);
      return EXIT.FAIL;
    }
    io.err(`init failed: ${redactError(err)}`);
    io.err("Nothing secret was printed. Fix the cause and run init again; finished steps are skipped.");
    return EXIT.FAIL;
  } finally {
    await conn.db.close();
  }
}

class InitRefused extends Error {}

async function runInit(io: Io, p: InitPlan, db: DbHandle, targetUrl: string, adminRef: string, steps: Steps): Promise<number> {
  const s = await inspect(db);
  if (s.instance && s.instance.tenantSlug === p.tenantSlug) p.business = s.instance.tenantName;
  if (!p.ownerName) p.ownerName = s.instance?.owner === p.owner ? s.instance.ownerName : p.owner[0].toUpperCase() + p.owner.slice(1);
  io.out(`Connected to database ${s.database} as ${s.user}${s.superuser ? " (superuser)" : ""}.`);

  // 1. Extensions available at all.
  const missing = ["vector", "pgcrypto"].filter((e) => !s.available.has(e) && !s.installed.has(e));
  if (missing.length) {
    throw new InitRefused(`this server does not offer ${missing.join(" and ")}. Install pgvector (macOS: brew install pgvector; `
      + "Debian/Ubuntu: apt install postgresql-<version>-pgvector) or use a host that ships it (Supabase, Neon, RDS).");
  }
  steps.skip("pgvector and pgcrypto are available");

  // An existing instance must be this business and owner.
  if (s.instance && (s.instance.tenantSlug !== p.tenantSlug || s.instance.owner !== p.owner)) {
    throw new InitRefused(`this database already holds the memory of ${s.instance.tenantName} (${s.instance.tenantSlug}, owner ${s.instance.owner}). `
      + "init only adds to the business it was set up for; use another database for a different business.");
  }

  // 2. Extensions in the `extensions` schema.
  if (extensionsPlaced(s)) {
    steps.skip("extensions already live in schema extensions");
  } else if (s.superuser) {
    if (!p.dryRun) await db.query(sqlFile("0000_extensions.sql"));
    steps.done("place pgcrypto and pgvector in schema extensions (0000_extensions.sql)");
    const moved = [...s.installed].filter(([, schema]) => schema !== "extensions").map(([ext, schema]) => `${ext} (was in ${schema})`);
    if (moved.length) {
      steps.note(`moved ${moved.join(", ")}; unqualified references keep working through the database search_path.`);
      steps.note("Restart anything already connected to this database (the Myco engine, for one) so new sessions pick that up.");
    }
  } else {
    // Managed Postgres: no superuser. Supabase and others let the admin login create allowed extensions.
    steps.note(`${s.user} is not a superuser (normal on managed Postgres such as Supabase), so 0000_extensions.sql cannot run as written.`);
    if (p.dryRun) {
      steps.done("try to create pgcrypto and vector in schema extensions");
    } else {
      try {
        await db.query("begin");
        await db.query("create schema if not exists extensions");
        for (const ext of ["pgcrypto", "vector"]) {
          const where = s.installed.get(ext);
          if (!where) await db.query(`create extension if not exists ${ext} with schema extensions`);
          else if (where !== "extensions") await db.query(`alter extension ${ext} set schema extensions`);
        }
        await db.query("commit");
        steps.done("create pgcrypto and vector in schema extensions");
      } catch (err) {
        await db.query("rollback").catch(() => undefined);
        throw new InitRefused(`could not place the extensions as ${s.user} (${redactError(err)}). `
          + "Enable pgcrypto and vector in the schema `extensions` from your provider's dashboard (Supabase: Database > Extensions), "
          + "or run 0000_extensions.sql once as a superuser, then run init again.");
      }
    }
  }

  // 3. The schema owner.
  let ownerRole: string | null = null;
  if (s.hasMemory) {
    const res = await db.query("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'memory'");
    const schemaOwner = String(res.rows[0].owner);
    ownerRole = schemaOwner === s.user ? null : schemaOwner;
    steps.skip(`schema memory exists, owned by ${schemaOwner}`);
  } else if (s.superuser) {
    ownerRole = p.ownerRole ?? roleFor(s.database, "owner");
    if (await roleExists(db, ownerRole)) {
      steps.skip(`owner role ${ownerRole} exists`);
    } else {
      if (!p.dryRun) await db.query(`create role ${quoteIdent(ownerRole)} nologin nosuperuser bypassrls createrole`);
      steps.done(`create owner role ${ownerRole} (no login, bypasses row-level security)`);
    }
    if (!p.dryRun) {
      await db.query(`grant create, connect, temporary on database ${quoteIdent(s.database)} to ${quoteIdent(ownerRole)}`);
      await db.query(`grant all on schema extensions to ${quoteIdent(ownerRole)}`);
    }
  } else {
    if (!s.bypassRls) {
      throw new InitRefused(`${s.user} does not bypass row-level security, so it cannot own the memory schema. `
        + "Connect as a role that does (Supabase's postgres role does), or pass --superuser-url-ref.");
    }
    steps.note(`${s.user} will own the memory schema (it bypasses row-level security).`);
  }
  if (ownerRole && !p.dryRun) await db.query(`set role ${quoteIdent(ownerRole)}`);

  // 4. Schema files, as the owner.
  if (!s.hasMemory) {
    if (!p.dryRun) {
      await db.query("begin");
      try {
        for (const f of OWNER_FILES) await db.query(sqlFile(f));
        await db.query("commit");
      } catch (err) {
        await db.query("rollback").catch(() => undefined);
        throw err;
      }
      await db.query(sqlFile(UPGRADE_FILE)); // its own transaction; changes nothing on a fresh install
      await db.query("begin");
      for (const f of TAIL_FILES) await db.query(sqlFile(f));
      await db.query("commit");
    }
    steps.done("apply memory schema 0001-0011");
  } else if (!s.complete) {
    if (!p.dryRun) {
      await db.query(sqlFile("0007_dream_merge.sql"));
      await db.query(sqlFile(UPGRADE_FILE));
      for (const f of TAIL_FILES) await db.query(sqlFile(f));
    }
    steps.done("bring the memory schema up to 0011 (0007-0011; each is a no-op where already applied)");
  } else {
    steps.skip("memory schema 0001-0011 already applied");
  }

  if (p.dryRun && !s.hasMemory) {
    steps.done(`bootstrap ${p.business} with houses ${p.houses.map((h) => h.slug).join(", ")}, unassigned`);
    steps.done(`add entity ${p.business} (business) to house ${p.tenantSlug}`);
    steps.done(`create gateway login ${p.serviceRole ?? roleFor(s.database, "service")}; password to ${serviceUrlFile(io.env)} (0600)`);
    for (const r of p.runtimes) steps.done(`provision binding ${r} (read and write at internal); credential to ${credentialFile(io.env, r)} (0600)`);
    steps.done(`write ${configPath(io.env)}`);
    return EXIT.OK;
  }

  // 5. Bootstrap (idempotent; adds missing houses).
  const before = s.instance ? await houseSlugs(db) : new Set<string>();
  const info: InstanceInfo = { tenantSlug: p.tenantSlug, tenantName: p.business, owner: p.owner, ownerName: p.ownerName };
  const newHouses = p.dryRun ? p.houses.map((h) => h.slug).filter((h) => !before.has(h)) : await addHouses(db, info, p.houses);
  if (!s.instance) steps.done(`bootstrap ${p.business}: owner ${p.owner}, houses ${p.houses.map((h) => h.slug).join(", ")}, unassigned`);
  else if (newHouses.length) steps.done(`add houses ${newHouses.join(", ")}`);
  else steps.skip(`${p.business} is already bootstrapped with every requested house`);

  if (p.dryRun) {
    steps.note("(dry run) gateway login, bindings and config are checked on a real run");
    return EXIT.OK;
  }
  const ent = await addEntity(db, p.business, "business", p.tenantSlug);
  if (ent.created || ent.placed) steps.done(`add entity ${p.business} (business) to house ${p.tenantSlug}`);
  else steps.skip(`entity ${p.business} exists`);

  // 6. Gateway login. Role DDL runs as the connecting login, not the owner role.
  if (ownerRole) await db.query("reset role");
  const service = p.serviceRole ?? roleFor(s.database, "service");
  const urlFile = serviceUrlFile(io.env);
  const existingUrl = readSecretFile(urlFile);
  const reuse = existingUrl && (() => {
    try {
      const u = new URL(existingUrl);
      return decodeURIComponent(u.username) === loginName(targetUrl, service) && databaseName(existingUrl) === s.database;
    } catch {
      return false;
    }
  })();
  if (await roleExists(db, service)) {
    if (reuse) {
      steps.skip(`gateway login ${service} exists; its password file is in place`);
    } else {
      const password = secret(24);
      await db.query(`alter role ${quoteIdent(service)} password ${literal(scramVerifier(password))}`);
      writeSecretFile(urlFile, withLogin(targetUrl, loginName(targetUrl, service), password));
      steps.done(`gateway login ${service} existed without a local password file: set a new password (in ${urlFile})`);
    }
  } else {
    const password = secret(24);
    await db.query(`create role ${quoteIdent(service)} login nosuperuser nobypassrls nocreatedb nocreaterole inherit password ${literal(scramVerifier(password))}`);
    try {
      await db.query(`grant memory_gateway to ${quoteIdent(service)}`);
    } catch (err) {
      throw new InitRefused(`created ${service} but could not add it to memory_gateway (${redactError(err)}). `
        + `A role that administers memory_gateway must run: grant memory_gateway to ${service};`);
    }
    writeSecretFile(urlFile, withLogin(targetUrl, loginName(targetUrl, service), password));
    steps.done(`create gateway login ${service} (member of memory_gateway, bypasses nothing); connection in ${urlFile} (0600)`);
  }
  await db.query(`grant connect on database ${quoteIdent(s.database)} to ${quoteIdent(service)}`);
  if (ownerRole) await db.query(`set role ${quoteIdent(ownerRole)}`);

  // 7. One binding per runtime.
  const bindings: NonNullable<MemoryConfig["bindings"]> = {};
  for (const runtime of p.runtimes) {
    const audience = `mcp.${runtime}`;
    const file = credentialFile(io.env, runtime);
    const existing = await db.query(
      "select binding_id from memory.agent_bindings where tenant_id = memory.instance_tenant_id() and runtime_name = $1 and status = 'active'", [runtime]);
    let bindingId: string;
    if (existing.rows[0]) {
      bindingId = String(existing.rows[0].binding_id);
      const local = readSecretFile(file);
      let valid = false;
      if (local) {
        try {
          const r = await db.query("select binding_id from memory.authenticate_credential($1, $2)", [local, audience]);
          valid = String(r.rows[0]?.binding_id) === bindingId;
        } catch {
          valid = false;
        }
      }
      if (valid) {
        steps.skip(`binding ${runtime} exists and its credential file works`);
      } else {
        const credential = secret(32);
        await db.query("begin");
        await db.query(
          "update memory.credential_issuances set status = 'revoked', revoked_at = now() where binding_id = $1 and status = 'active'", [bindingId]);
        await db.query(
          `insert into memory.credential_issuances (tenant_id, binding_id, credential_hash, credential_hint, audience, issued_by)
           values (memory.instance_tenant_id(), $1, extensions.crypt($2, extensions.gen_salt('bf')), $3, $4, memory.owner_principal())`,
          [bindingId, credential, credentialHint(runtime), audience]);
        await db.query("commit");
        writeSecretFile(file, credential);
        steps.done(`binding ${runtime} existed without a working local credential: issued a new one (old ones revoked), in ${file}`);
      }
    } else {
      const credential = secret(32);
      const r = await db.query(
        "select memory.provision_binding($1, $2, $3, extensions.crypt($4, extensions.gen_salt('bf')), $5) as id",
        [runtime, runtime, audience, credential, credentialHint(runtime)]);
      bindingId = String(r.rows[0].id);
      writeSecretFile(file, credential);
      steps.done(`provision binding ${runtime} (audience ${audience}); credential in ${file} (0600)`);
    }
    for (const action of ["read", "write"] as const) {
      const has = await db.query(
        `select 1 from memory.capability_grants grant_row
          where grant_row.binding_id = $1 and grant_row.action = $2::memory.capability_action
            and grant_row.principal_id = memory.owner_principal() and grant_row.house_id is null and grant_row.entity_id is null
            and grant_row.client_scope is null and grant_row.task_scope is null and grant_row.max_sensitivity = 'internal'
            and grant_row.revoked_at is null and (grant_row.expires_at is null or grant_row.expires_at > now())`,
        [bindingId, action]);
      if (!has.rows.length) {
        await db.query(
          "select memory.grant_capability($1, $2::memory.capability_action, memory.owner_principal(), null, null, null, null, 'internal', 'owner agent')",
          [bindingId, action]);
        steps.done(`grant ${runtime} ${action} on the owner's facts, up to internal`);
      }
    }
    bindings[runtime] = { audience, credentialRef: `file:${file}` };
  }

  // 8. Config: references only.
  const cfg = loadConfig(io.env);
  const next: MemoryConfig = {
    ...cfg,
    databaseUrl: undefined,
    databaseUrlRef: `file:${urlFile}`,
    adminDatabaseUrlRef: adminRef,
    adminDatabase: s.database,
    ownerRole: ownerRole ?? undefined,
    binding: cfg.binding && (cfg.bindings?.[cfg.binding] || bindings[cfg.binding]) ? cfg.binding : p.runtimes[0],
    bindings: { ...(cfg.bindings ?? {}), ...bindings },
    ownerName: p.ownerName,
    businessName: p.business,
    primaryHouse: p.tenantSlug,
    template: p.templatePath ? undefined : p.template.id,
    templatePath: p.templatePath ?? undefined,
  };
  for (const key of Object.keys(next) as Array<keyof MemoryConfig>) if (next[key] === undefined) delete next[key];
  const written = saveConfig(io.env, next);
  steps.done(`write ${written} (references only; no secret in it)`);

  if (p.nextSteps) printNextSteps(io, p);
  return EXIT.OK;
}

function printNextSteps(io: Io, p: InitPlan): void {
  const cmds: Array<[string, string]> = [["mycobrain-memory health", "check the store answers"]];
  for (const r of p.runtimes) {
    if (r === "claude-code" || r === "codex") {
      cmds.push([`mycobrain-memory hooks print --runtime ${r}`, `merge into ${r === "codex" ? "~/.codex/hooks.json" : "~/.claude/settings.json"}`]);
    }
  }
  cmds.push(["mycobrain-memory service install", "background worker: harvest, embed, outbox"]);
  if (p.template.houseStrategy === "per_client") cmds.push(['mycobrain-memory house add <slug> "<Client Name>"', "one house per client"]);
  cmds.push(['mycobrain-memory entity add "<Name>" --kind <kind> --house <slug>', `kinds: ${p.template.entityKinds.map((k) => k.kind).join(", ")}`]);
  const width = Math.max(...cmds.map(([c]) => c.length)) + 2;
  io.out(["", `Memory for ${p.business} is ready.`, "", "Next:", ...cmds.map(([c, why]) => `  ${c.padEnd(width)}# ${why}`)].join("\n"));
}
