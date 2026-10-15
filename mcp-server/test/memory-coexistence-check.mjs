#!/usr/bin/env node
/**
 * The engine and the portable memory store in ONE database, end to end.
 *
 * Builds the shared database in both orders, each followed by the same
 * neutral fixture business:
 *
 *   engine first  the way an existing install grows into 1.3: the engine
 *                 migrations (supabase/migrations, which put pgcrypto and
 *                 pgvector in public), then 0000_extensions.sql as the
 *                 superuser (moves both into `extensions` and adds that schema
 *                 to the database search_path), then the memory schema as its
 *                 owner. 0001 is first shown to refuse, with nothing changed,
 *                 while the extensions are still in public.
 *   memory first  0000 and the memory schema on an empty database, then the
 *                 engine migrations.
 *
 * In both it checks that the engine's unqualified references (vector, <=>,
 * crypt, gen_salt) still resolve in a new session. It then drives the BUILT
 * server over MCP stdio, exactly as an agent runtime would, and checks:
 *
 *   1. engine-database mode: MEMORY_DATABASE_URL unset, the server finds the
 *      memory schema in DATABASE_URL and serves both the engine tools and
 *      brain_memory_write / brain_memory_context from one process;
 *   2. the memory tools' security semantics there: idempotent replay, a
 *      changed replay refused, supersession with a reason, history by as_of,
 *      the sanitizer, the store-assigned authority, and the owner named by the
 *      store;
 *   3. a least-privilege memory login (non-bypass member of memory_gateway)
 *      pointed at the same database through MEMORY_DATABASE_URL, with a
 *      binding whose read grant covers one house only: it never sees the
 *      other house;
 *   4. a clear "Memory store not configured" error both with no memory
 *      variables and with an engine database that lacks the memory schema;
 *   5. on the memory-first database, the engine tools and a memory write and
 *      read from one process.
 *
 *   MYCO_TEST_SUPERUSER_URL=postgresql://postgres@127.0.0.1:5432/postgres \
 *     node test/memory-coexistence-check.mjs
 *
 * The superuser URL is only used to create and drop the throwaway databases
 * myco_memory_coexist / myco_memory_coexist_mfirst / myco_memory_coexist_empty
 * and the roles
 * myco_coexist_owner / myco_coexist_service. Nothing else is touched.
 * KEEP_DATABASE=1 leaves them in place. Skips (exit 0) when the URL is unset.
 * Requires `npm run build` first.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(here, "..");
const engineMigrations = path.resolve(pkgDir, "..", "supabase", "migrations");
const memorySchemaDir = process.env.PORTABLE_MEMORY_SCHEMA_DIR
  ? path.resolve(process.env.PORTABLE_MEMORY_SCHEMA_DIR)
  : path.resolve(pkgDir, "memory-schema");
// Applied by a superuser before the owner's files.
const EXTENSIONS_FILE = "0000_extensions.sql";
const MEMORY_FILES = [
  "0001_canonical.sql", "0002_gateway_api.sql", "0003_read_api.sql", "0004_write_api.sql",
  "0005_semantic_recall.sql", "0006_derived_layer.sql", "0007_dream_merge.sql",
  "0008_generalize_instance.sql", "0009_generic_source_kinds.sql", "0010_catalog_read.sql",
  "0011_history_read.sql",
];

const superUrl = process.env.MYCO_TEST_SUPERUSER_URL;
if (!superUrl) {
  console.log("[memory-coexistence] MYCO_TEST_SUPERUSER_URL not set; skipped");
  process.exit(0);
}
if (!fs.existsSync(path.join(pkgDir, "dist", "index.js"))) {
  console.error("[memory-coexistence] build first: npm run build");
  process.exit(1);
}
for (const file of [EXTENSIONS_FILE, ...MEMORY_FILES]) {
  if (!fs.existsSync(path.join(memorySchemaDir, file))) {
    console.error(`[memory-coexistence] missing ${file}; set PORTABLE_MEMORY_SCHEMA_DIR`);
    process.exit(1);
  }
}

const DB = "myco_memory_coexist";
const MEMORY_FIRST_DB = "myco_memory_coexist_mfirst";
const EMPTY_DB = "myco_memory_coexist_empty";
const OWNER_ROLE = "myco_coexist_owner";
const SERVICE_ROLE = "myco_coexist_service";
const PASSWORD = "coexist";
const CRED = "coexist-credential-0123456789abcdef";
const SCOPED_CRED = "coexist-scoped-credential-0123456789abcdef";
const OWNER = "alex";
const STAMP = `run${process.pid}`;
// Seeded by supabase/migrations/20260601000045_seed_default_local_workspace.sql
const API_KEY = "brain_00000000-0000-0000-0000-000000000001_00000000-0000-0000-0000-0000000000a1_localdev";

let failures = 0;
const ok = (msg) => console.log(`ok   ${msg}`);
const bad = (msg) => {
  failures++;
  console.error(`FAIL ${msg}`);
};
const check = (cond, msg, detail) => (cond ? ok(msg) : bad(detail ? `${msg}: ${detail}` : msg));

function urlFor(database, user, password) {
  const url = new URL(superUrl);
  url.pathname = `/${database}`;
  if (user) {
    url.username = user;
    url.password = password ?? "";
  }
  return url.toString();
}

async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url, ssl: false });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function cleanup() {
  await withClient(superUrl, async (c) => {
    for (const db of [DB, MEMORY_FIRST_DB, EMPTY_DB]) await c.query(`drop database if exists ${db} with (force)`);
    for (const role of [SERVICE_ROLE, OWNER_ROLE]) await c.query(`drop role if exists ${role}`);
  });
}

// ── 1. Build the shared databases, in both orders ────────────────────────
await cleanup();
await withClient(superUrl, async (c) => {
  await c.query(`create role ${OWNER_ROLE} login nosuperuser bypassrls createrole password '${PASSWORD}'`);
  await c.query(`create database ${DB} owner ${OWNER_ROLE}`);
  await c.query(`create database ${MEMORY_FIRST_DB} owner ${OWNER_ROLE}`);
  await c.query(`create database ${EMPTY_DB}`);
});

const engineFiles = fs.readdirSync(engineMigrations).filter((f) => f.endsWith(".sql")).sort();
const sqlFile = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8");
// Engine migrations, applied the way CI and the docker quickstart do (as the superuser).
const applyEngine = (db) => withClient(urlFor(db), async (c) => {
  for (const f of engineFiles) await c.query(sqlFile(engineMigrations, f));
});
const applyExtensions = (db) => withClient(urlFor(db), (c) => c.query(sqlFile(memorySchemaDir, EXTENSIONS_FILE)));
const applyMemory = (db) => withClient(urlFor(db, OWNER_ROLE, PASSWORD), async (c) => {
  for (const f of MEMORY_FILES) await c.query(sqlFile(memorySchemaDir, f));
});
const extensionSchemas = (db) => withClient(urlFor(db), async (c) =>
  (await c.query("select e.extname || '=' || n.nspname as placed from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname in ('pgcrypto', 'vector') order by 1")).rows.map((r) => r.placed).join(" "));

// Engine first.
await applyEngine(DB);
ok(`engine first: engine migrations applied (${engineFiles.length} files)`);
check(await extensionSchemas(DB) === "pgcrypto=public vector=public", "the engine installs pgcrypto and pgvector in public");
let refused = "";
try {
  await withClient(urlFor(DB, OWNER_ROLE, PASSWORD), (c) => c.query(sqlFile(memorySchemaDir, MEMORY_FILES[0])));
} catch (error) {
  refused = error.message;
}
const leftBehind = await withClient(urlFor(DB), async (c) =>
  (await c.query("select count(*)::int as n from pg_namespace where nspname = 'memory'")).rows[0].n);
check(/Extensions outside the extensions schema/.test(refused) && leftBehind === 0,
  "0001 refuses, with nothing created, while the extensions are outside the extensions schema", refused || "accepted");
await applyExtensions(DB);
await applyExtensions(DB); // idempotent
check(await extensionSchemas(DB) === "pgcrypto=extensions vector=extensions", "0000 moved both extensions into the extensions schema");
await applyMemory(DB);
ok("engine first: portable memory schema applied beside the engine");

// Memory first.
await applyExtensions(MEMORY_FIRST_DB);
await applyMemory(MEMORY_FIRST_DB);
await applyEngine(MEMORY_FIRST_DB);
check(await extensionSchemas(MEMORY_FIRST_DB) === "pgcrypto=extensions vector=extensions", "memory first: the engine migrations reuse the extensions in place");
ok(`memory first: memory schema, then engine migrations (${engineFiles.length} files)`);

// The engine names extension objects without a schema; a new session must
// still resolve them, as the superuser and as a plain login.
for (const db of [DB, MEMORY_FIRST_DB]) {
  const probe = async (url) => withClient(url, async (c) => {
    const row = (await c.query(
      "select ('[1,2,3]'::vector <=> '[1,2,4]'::vector) > 0 as distance, crypt('x', gen_salt('bf')) <> '' as hashed, " +
      "(select atttypid = 'extensions.vector'::regtype from pg_attribute where attrelid = 'public.chunks'::regclass and attname = 'embedding') as column_ok",
    )).rows[0];
    return row.distance && row.hashed && row.column_ok;
  });
  check(await probe(urlFor(db)), `${db}: engine's unqualified vector, <=>, crypt and gen_salt resolve (superuser session)`);
  check(await probe(urlFor(db, OWNER_ROLE, PASSWORD)), `${db}: they resolve for a non-superuser login too`);
}

// Fixture: one business, two houses, an agent binding with full scope and
// one whose read grant covers client-a only.
const bootstrap = (db) => withClient(urlFor(db, OWNER_ROLE, PASSWORD), async (c) => {
  await c.query(
    `select memory.bootstrap_instance('acme-studio', 'Acme Studio', $1, 'Alex',
       '[{"slug": "acme-studio", "display_name": "Acme Studio"}, "client-a"]'::jsonb)`,
    [OWNER],
  );
  const full = (await c.query(
    "select memory.provision_binding('coexist-agent', 'coexist-agent', 'mcp.coexist', extensions.crypt($1, extensions.gen_salt('bf')), 'coexist')",
    [CRED],
  )).rows[0].provision_binding;
  await c.query("select memory.grant_capability($1, 'write', $2, null, null, null, null, 'internal', 'coexist write')", [full, OWNER]);
  await c.query("select memory.grant_capability($1, 'read', $2, null, null, null, null, 'internal', 'coexist read')", [full, OWNER]);
  const scoped = (await c.query(
    "select memory.provision_binding('coexist-scoped', 'coexist-scoped', 'mcp.scoped', extensions.crypt($1, extensions.gen_salt('bf')), 'scoped')",
    [SCOPED_CRED],
  )).rows[0].provision_binding;
  const clientA = (await c.query("select house_id from memory.houses where slug = 'client-a'")).rows[0].house_id;
  await c.query("select memory.grant_capability($1, 'read', $2, $3, null, null, null, 'internal', 'client-a only')", [scoped, OWNER, clientA]);
});
await bootstrap(DB);
await bootstrap(MEMORY_FIRST_DB);
await withClient(superUrl, async (c) => {
  await c.query(`create role ${SERVICE_ROLE} login nosuperuser nobypassrls inherit password '${PASSWORD}' in role memory_gateway`);
  await c.query(`grant connect on database ${DB} to ${SERVICE_ROLE}`);
});
ok("fixture bootstrapped in both databases: tenant acme-studio, owner alex, houses acme-studio / client-a / unassigned");

// ── 2. Drive the built server ────────────────────────────────────────────
const ENGINE_URL = urlFor(DB);
const MEMORY_KEYS = ["MEMORY_DATABASE_URL", "MEMORY_GATEWAY_CREDENTIAL", "MEMORY_GATEWAY_AUDIENCE", "MEMORY_DATABASE_SSL", "BRAIN_TRUST_REQUEST_IDENTITY"];

async function withServer(extraEnv, fn) {
  const env = { ...process.env };
  for (const key of MEMORY_KEYS) delete env[key];
  // Keyword-only engine: no embedding provider, so nothing leaves the machine.
  for (const key of ["SUPABASE_DB_URL", "BRAIN_OPENAI_API_KEY", "BRAIN_OLLAMA_BASE_URL", "BRAIN_EMBED_PROVIDER", "BRAIN_SERVICE_ROLE_KEY"]) delete env[key];
  Object.assign(env, {
    // Keep a developer .env from re-injecting variables into the server.
    DOTENV_CONFIG_PATH: "/dev/null",
    DATABASE_SSL: "false",
    BRAIN_API_KEY: API_KEY,
    ...extraEnv,
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(pkgDir, "dist", "index.js")],
    cwd: pkgDir,
    env,
    stderr: "pipe",
  });
  const client = new Client({ name: "memory-coexistence-check", version: "0.0.0" });
  await client.connect(transport);
  const call = async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    const text = response.content?.[0]?.text ?? "";
    return response.isError ? { error: text } : { result: JSON.parse(text) };
  };
  try {
    return await fn(call, client);
  } finally {
    await client.close();
  }
}

const memoryWrite = (overrides = {}) => ({
  content: `Coexist ${STAMP}: The owner prefers Tuesday morning calls.`,
  source: { kind: "manual", ref: `coexist://${STAMP}/source`, recorded_at: "2026-09-01T10:00:00.000Z" },
  event_date: "2026-09-01",
  effective_from: "2026-09-01T00:00:00.000Z",
  classification: {
    house: "acme-studio", lifecycle: "active", fact_type: "assertion", assertion_type: "preference",
    domain: "personal", volatility: "slow", sensitivity: "normal", relation: "internal",
  },
  idempotency_key: `coexist-${STAMP}-tuesday`,
  trace_id: `coexist-${STAMP}-trace`,
  raw_payload: { source: "coexist", stamp: STAMP },
  ...overrides,
});

// 2a. One process, one DATABASE_URL: engine tools and memory tools together.
await withServer(
  { DATABASE_URL: ENGINE_URL, MEMORY_GATEWAY_CREDENTIAL: CRED, MEMORY_GATEWAY_AUDIENCE: "mcp.coexist" },
  async (call, client) => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    check(names.includes("brain_memory_context") && names.includes("brain_memory_write") && names.includes("brain_context_pack"),
      "server lists the memory tools beside the engine tools");
    const described = JSON.stringify(tools.filter((t) => t.name.startsWith("brain_memory")));
    // The business and its owner live in the database; descriptions must not
    // carry any instance's names, not even this fixture's.
    check(!/acme|\balex\b/i.test(described), "memory tool descriptions name no particular business or owner");

    // Engine smoke: save and recall through the engine on the same database.
    const saved = await call("brain_save_memory", {
      content: `Coexist ${STAMP}: the engine still stores scratchpad notes.`,
      idempotency_key: `coexist-${STAMP}-engine`,
    });
    check(!saved.error, "engine brain_save_memory works in the shared database", saved.error);
    const recalled = await call("brain_recall_memory", { query: `scratchpad notes ${STAMP}` });
    check(!recalled.error && JSON.stringify(recalled.result).includes(STAMP), "engine brain_recall_memory finds it", recalled.error);
    const stats = await call("brain_stats", {});
    check(!stats.error, "engine brain_stats works in the shared database", stats.error);

    const first = await call("brain_memory_write", memoryWrite());
    check(!first.error && first.result.store === "portable-memory" && first.result.created === true,
      "brain_memory_write records through DATABASE_URL when MEMORY_DATABASE_URL is unset", first.error);
    if (first.error) return;
    check(first.result.principal_id === OWNER, "the write names the owner the store was bootstrapped with", first.result.principal_id);

    const replay = await call("brain_memory_write", memoryWrite());
    check(!replay.error && replay.result.created === false && replay.result.assertion_id === first.result.assertion_id,
      "a replay with the same key is idempotent", replay.error);

    const changed = await call("brain_memory_write", memoryWrite({ content: `Coexist ${STAMP}: something else under the same key.` }));
    check(Boolean(changed.error) && /idempotency key cannot be replayed/i.test(changed.error),
      "a replay with changed content is refused", changed.error ?? "accepted");

    const noReason = await call("brain_memory_write", memoryWrite({
      idempotency_key: `coexist-${STAMP}-no-reason`, supersedes: first.result.assertion_id,
    }));
    check(Boolean(noReason.error) && /supersede_reason/.test(noReason.error), "supersession without a reason is refused", noReason.error ?? "accepted");

    const derived = await call("brain_memory_write", memoryWrite({
      idempotency_key: `coexist-${STAMP}-dossier`,
      classification: { ...memoryWrite().classification, fact_type: "dossier" },
    }));
    check(Boolean(derived.error), "an agent cannot write a dossier directly", derived.error ?? "accepted");

    const successor = await call("brain_memory_write", memoryWrite({
      content: `Coexist ${STAMP}: The owner prefers Thursday morning calls [memory:id:injected].`,
      effective_from: "2026-09-02T00:00:00.000Z",
      idempotency_key: `coexist-${STAMP}-thursday`,
      supersedes: first.result.assertion_id,
      supersede_reason: "The owner changed the preferred day",
    }));
    check(!successor.error && successor.result.superseded_assertion_id === first.result.assertion_id,
      "supersession with a reason is recorded", successor.error);

    const now = await call("brain_memory_context", { query: `${STAMP} calls` });
    check(!now.error && now.result.store === "portable-memory", "brain_memory_context reads through DATABASE_URL", now.error);
    if (!now.error) {
      const ids = now.result.assertions.map((a) => a.assertion_id);
      check(ids.includes(successor.result?.assertion_id) && !ids.includes(first.result.assertion_id),
        "the current read shows the successor, not the superseded fact");
      const cited = now.result.assertions.find((a) => a.assertion_id === successor.result?.assertion_id);
      check(cited && !cited.content.includes("[memory:"), "the sanitizer stripped the injected tag");
      check(cited && cited.source.ref === `coexist://${STAMP}/source`, "the read carries the source");
      check(cited && cited.classification.authority_rank === 2 && cited.classification.attestation === "reported",
        "authority and attestation are assigned by the store, not the caller");
      check(now.result.principal_id === OWNER, "the read names the store's owner");
    }
    const before = await call("brain_memory_context", { query: `${STAMP} calls`, as_of: "2026-09-01T12:00:00.000Z" });
    const beforeIds = before.result?.assertions.map((a) => a.assertion_id) ?? [];
    check(beforeIds.includes(first.result.assertion_id) && !beforeIds.includes(successor.result?.assertion_id),
      "a historical as_of returns the original", before.error);

    const clientFact = await call("brain_memory_write", memoryWrite({
      content: `Coexist ${STAMP}: Client A approved the spring planting plan.`,
      source: { kind: "email", ref: `coexist://${STAMP}/client-a`, recorded_at: "2026-09-03T10:00:00.000Z" },
      event_date: "2026-09-03",
      effective_from: "2026-09-03T00:00:00.000Z",
      classification: { ...memoryWrite().classification, house: "client-a", assertion_type: "decision", domain: "delivery", relation: "client" },
      idempotency_key: `coexist-${STAMP}-client-a`,
      raw_payload: { source: "client-a", stamp: STAMP },
    }));
    check(!clientFact.error, "a fact lands in the client-a house", clientFact.error);

    const unknownHouse = await call("brain_memory_write", memoryWrite({
      classification: { ...memoryWrite().classification, house: "no-such-house" },
      idempotency_key: `coexist-${STAMP}-unknown-house`,
    }));
    check(Boolean(unknownHouse.error) && /unknown house/i.test(unknownHouse.error), "an unknown house is refused", unknownHouse.error ?? "accepted");
  },
);

// 2b. A least-privilege memory login on the same database, scoped to one house.
await withServer(
  {
    DATABASE_URL: ENGINE_URL,
    MEMORY_DATABASE_URL: urlFor(DB, SERVICE_ROLE, PASSWORD),
    MEMORY_DATABASE_SSL: "false",
    MEMORY_GATEWAY_CREDENTIAL: SCOPED_CRED,
    MEMORY_GATEWAY_AUDIENCE: "mcp.scoped",
  },
  async (call) => {
    const read = await call("brain_memory_context", { query: STAMP, limit: 50 });
    check(!read.error, "a non-bypass memory_gateway login reads through the gateway", read.error);
    if (!read.error) {
      const houses = new Set(read.result.assertions.map((a) => a.classification.house));
      check(houses.has("client-a") && !houses.has("acme-studio"),
        "a binding scoped to client-a sees client-a facts and none from acme-studio", JSON.stringify([...houses]));
      const widened = await call("brain_memory_context", { query: STAMP, house: "acme-studio" });
      check(!widened.error && widened.result.assertions.length === 0, "a house filter cannot widen the binding's scope");
    }
    const write = await call("brain_memory_write", memoryWrite({ idempotency_key: `coexist-${STAMP}-scoped-write` }));
    check(Boolean(write.error), "a read-only binding cannot write", write.error ?? "accepted");
    const spoof = await call("brain_memory_context", { query: STAMP, credential: CRED, audience: "mcp.coexist" });
    const spoofHouses = new Set(spoof.result?.assertions.map((a) => a.classification.house) ?? []);
    check(!spoof.error && !spoofHouses.has("acme-studio"), "a credential passed in tool input is ignored");
  },
);

// 2b'. Memory first: the engine tools and the memory tools from one process.
await withServer(
  { DATABASE_URL: urlFor(MEMORY_FIRST_DB), MEMORY_GATEWAY_CREDENTIAL: CRED, MEMORY_GATEWAY_AUDIENCE: "mcp.coexist" },
  async (call) => {
    const saved = await call("brain_save_memory", {
      content: `Coexist ${STAMP}: memory-first engine scratchpad note.`,
      idempotency_key: `coexist-${STAMP}-mfirst-engine`,
    });
    check(!saved.error, "memory first: engine brain_save_memory works", saved.error);
    const recalled = await call("brain_recall_memory", { query: `memory-first scratchpad ${STAMP}` });
    check(!recalled.error && JSON.stringify(recalled.result).includes(STAMP), "memory first: engine brain_recall_memory finds it", recalled.error);
    const written = await call("brain_memory_write", memoryWrite({
      source: { kind: "meeting-transcript", ref: `coexist://${STAMP}/mfirst`, recorded_at: "2026-09-01T10:00:00.000Z" },
      idempotency_key: `coexist-${STAMP}-mfirst`,
    }));
    check(!written.error && written.result.created === true, "memory first: brain_memory_write records with a generic source kind", written.error);
    const read = await call("brain_memory_context", { query: `${STAMP} calls` });
    check(!read.error && read.result.assertions.some((a) => a.assertion_id === written.result?.assertion_id && a.source.kind === "meeting_transcript"),
      "memory first: brain_memory_context reads it back", read.error);
  },
);

// 2c. Not configured: no memory variables, and an engine database without the schema.
await withServer({ DATABASE_URL: ENGINE_URL }, async (call) => {
  const read = await call("brain_memory_context", { query: "anything" });
  check(Boolean(read.error) && /Memory store not configured/.test(read.error) && /MEMORY_GATEWAY_CREDENTIAL/.test(read.error)
    && /MEMORY_DATABASE_URL/.test(read.error), "with no memory variables the tools say the store is not configured", read.error);
});
await withServer(
  { DATABASE_URL: urlFor(EMPTY_DB), MEMORY_GATEWAY_CREDENTIAL: CRED, MEMORY_GATEWAY_AUDIENCE: "mcp.coexist" },
  async (call) => {
    const write = await call("brain_memory_write", memoryWrite({ idempotency_key: `coexist-${STAMP}-empty` }));
    check(Boolean(write.error) && /Memory store not configured/.test(write.error) && /DATABASE_URL/.test(write.error),
      "an engine database without the memory schema is reported, not used", write.error);
  },
);

if (process.env.KEEP_DATABASE !== "1") await cleanup();
if (failures > 0) {
  console.error(`[memory-coexistence] ${failures} check(s) failed`);
  process.exit(1);
}
console.log("[memory-coexistence] all checks passed");
