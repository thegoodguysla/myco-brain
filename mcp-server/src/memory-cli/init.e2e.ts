/**
 * `mycobrain-memory init` end to end: empty databases on a throwaway cluster
 * become working memories, through the same commands a user runs.
 *
 *   MYCOBRAIN_INIT_E2E_SUPERUSER_URL=postgresql://postgres@127.0.0.1:<port>/postgres \
 *     npm run test:e2e:memory-cli
 *
 * The cluster needs pgvector and pgcrypto. Every database this suite creates is
 * named init_test_<stamp>_*, its roles <db>_owner and <db>_service, and all of
 * them are dropped afterwards. Config, credentials and state go to temporary
 * directories. Skipped when the variable is unset; refuses a superuser URL on
 * anything but a loopback host.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, type Env } from "./config.js";
import type { Io } from "./context.js";
import { run } from "./main.js";

const SUPER = process.env.MYCOBRAIN_INIT_E2E_SUPERUSER_URL;
const enabled = Boolean(SUPER);
if (enabled && !/^(127\.0\.0\.1|localhost|\[::1\])$/.test(new URL(SUPER as string).hostname)) {
  throw new Error("MYCOBRAIN_INIT_E2E_SUPERUSER_URL must point at a local throwaway cluster");
}

const STAMP = `init_test_${Date.now().toString(36)}`;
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

interface TestIo extends Io {
  text(): string;
  errText(): string;
}

function makeIo(env: Env, stdin = ""): TestIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => stdin,
    exit: () => undefined,
    text: () => stdout.join("\n"),
    errText: () => stderr.join("\n"),
  };
}

function tempEnv(extra: Env = {}): Env & { HOME: string; MYCOBRAIN_MEMORY_CONFIG: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-init-e2e-"));
  return {
    HOME: home,
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, "config", "memory.json"),
    MYCOBRAIN_STATE_DIR: path.join(home, "state"),
    MYCOBRAIN_MEMORY_NO_RETRY: "1",
    ...extra,
  };
}

function track(db: string, roles: string[] = [`${db}_owner`, `${db}_service`]): string {
  created.dbs.push(db);
  created.roles.push(...roles);
  return db;
}

async function cli(env: Env, argv: string[], stdin = ""): Promise<{ code: number; out: string; err: string }> {
  const io = makeIo(env, stdin);
  const code = await run(argv, io);
  return { code, out: io.text(), err: io.errText() };
}

/** Everything secret init wrote, so the suite can assert none of it was printed. */
function secretsIn(env: { MYCOBRAIN_MEMORY_CONFIG: string }): string[] {
  const dir = path.join(path.dirname(env.MYCOBRAIN_MEMORY_CONFIG), "credentials");
  const values: string[] = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    const value = fs.readFileSync(path.join(dir, f), "utf8").trim();
    values.push(value);
    if (f.endsWith(".url")) values.push(decodeURIComponent(new URL(value).password));
  }
  return values;
}

function mode(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

afterAll(async () => {
  if (!enabled) return;
  for (const db of created.dbs) await superQuery(`drop database if exists "${db}" with (force)`).catch(() => undefined);
  // Service logins first: a role that granted memory_gateway to one cannot go before it.
  const ordered = [...created.roles].sort((a, b) => Number(b.endsWith("_service")) - Number(a.endsWith("_service")));
  for (const role of ordered) await superQuery(`drop role if exists "${role}"`).catch(() => undefined);
});

describe.skipIf(!enabled)("mycobrain-memory init on an empty database", () => {
  const verdantDb = `${STAMP}_verdant`;
  const verdantEnv = tempEnv({ INIT_SUPER_URL: url(verdantDb) });
  const verdantArgs = [
    "init", "--yes", "--database-url-ref", "env:INIT_SUPER_URL", "--superuser-url-ref", "env:INIT_SUPER_URL",
    "--business", "Verdant Grove Landscape Architecture", "--owner", "rosa", "--owner-name", "Rosa",
    "--template", "architecture-firm", "--house", "maple-street-hoa=Maple Street HOA", "--runtime", "claude-code,codex",
  ];

  it("architecture-firm: creates the database and a working memory for Verdant Grove", async () => {
    track(verdantDb);
    const r = await cli(verdantEnv, verdantArgs);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`done   create database ${verdantDb}`);
    expect(r.out).toContain("done   apply memory schema 0001-0011");
    expect(r.out).toContain("done   provision binding codex");
    expect(r.out).toContain("Memory for Verdant Grove Landscape Architecture is ready.");

    // References only in the config; secrets in 0600 files; none of them printed.
    const cfg = loadConfig(verdantEnv);
    expect(cfg.databaseUrl).toBeUndefined();
    expect(cfg.databaseUrlRef).toMatch(/^file:/);
    expect(cfg.template).toBe("architecture-firm");
    expect(cfg.primaryHouse).toBe("verdant-grove-landscape-architecture");
    expect(mode(verdantEnv.MYCOBRAIN_MEMORY_CONFIG)).toBe(0o600);
    const secrets = secretsIn(verdantEnv);
    expect(secrets).toHaveLength(4);
    const configText = fs.readFileSync(verdantEnv.MYCOBRAIN_MEMORY_CONFIG, "utf8");
    for (const s of secrets) {
      expect(r.out).not.toContain(s);
      expect(configText).not.toContain(s);
    }
    for (const f of fs.readdirSync(path.join(path.dirname(verdantEnv.MYCOBRAIN_MEMORY_CONFIG), "credentials"))) {
      expect(mode(path.join(path.dirname(verdantEnv.MYCOBRAIN_MEMORY_CONFIG), "credentials", f))).toBe(0o600);
    }

    // The gateway login is a plain member of memory_gateway.
    const role = await superQuery(`select rolsuper, rolbypassrls, pg_has_role(rolname, 'memory_gateway', 'member') as member
                                     from pg_roles where rolname = '${verdantDb}_service'`);
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false, member: true });
  });

  it("the banner shows Verdant Grove's houses and the template's guidance", async () => {
    const r = await cli(verdantEnv, ["hook", "session-start", "--as", "claude-code"], JSON.stringify({ session_id: "s1", cwd: "/tmp" }));
    expect(r.code).toBe(0);
    expect(r.out).toContain("Durable memory for Rosa's business");
    expect(r.out).toContain("Worth remembering for Verdant Grove Landscape Architecture (architecture or landscape architecture firm):");
    expect(r.out).toContain("- Permit and agency requirements, submission dates and conditions of approval.");
    expect(r.out).toContain("Houses: maple-street-hoa, verdant-grove-landscape-architecture, unassigned.");
    expect(r.out).toContain("Known entities: Verdant Grove Landscape Architecture.");
    expect(r.out).not.toContain("Memory unavailable");
  });

  it("a fact written by one runtime is recalled by the other", async () => {
    const w = await cli(verdantEnv, ["write", "--as", "codex", "--ref", `${STAMP}-permit`, "--text",
      "Maple Street HOA: county requires a tree protection plan before demolition; submitted 2026-03-04.",
      "--fact-type", "assertion", "--assertion-type", "commitment", "--domain", "delivery",
      "--house", "maple-street-hoa", "--event-date", "2026-03-04"]);
    expect(w.err).toBe("");
    expect(w.code).toBe(0);
    expect(JSON.parse(w.out).outcome).toBe("committed");
    const r = await cli(verdantEnv, ["recall", "--as", "claude-code", "-q", "tree protection plan demolition"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("county requires a tree protection plan");
    const lesson = await cli(verdantEnv, ["write", "--ref", `${STAMP}-lesson`, "--fact-type", "lesson", "--text",
      "Order container plants eight weeks ahead in spring; nurseries sell out of natives by April."]);
    expect(lesson.code).toBe(0);
    const banner = await cli(verdantEnv, ["hook", "session-start", "--as", "codex"], "{}");
    expect(banner.out).toContain("Order container plants eight weeks ahead");
  });

  it("the owner adds a client house and an entity, and the banner shows them", async () => {
    const h = await cli(verdantEnv, ["house", "add", "riverton-parks", "City", "of", "Riverton", "Parks"]);
    expect(h.code).toBe(0);
    expect(h.out).toContain("added house riverton-parks (City of Riverton Parks)");
    expect((await cli(verdantEnv, ["house", "add", "riverton-parks"])).out).toContain("already exists");
    const e = await cli(verdantEnv, ["entity", "add", "Riverside Park renovation", "--kind", "project", "--house", "riverton-parks"]);
    expect(e.code).toBe(0);
    expect(e.out).toContain("added entity Riverside Park renovation (project)");
    const banner = await cli(verdantEnv, ["hook", "session-start"], "{}");
    expect(banner.out).toContain("riverton-parks");
    expect(banner.out).toContain("Riverside Park renovation");
  });

  it("running init again adds only what is missing", async () => {
    const before = secretsIn(verdantEnv);
    const r = await cli(verdantEnv, [...verdantArgs, "--house", "hillcrest-residence"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("skip   memory schema 0001-0011 already applied");
    expect(r.out).toContain("done   add houses hillcrest-residence");
    expect(r.out).toContain("skip   binding claude-code exists and its credential file works");
    expect(r.out).toContain("skip   binding codex exists and its credential file works");
    expect(r.out).toContain("gateway login");
    expect(r.out).not.toContain("done   provision");
    expect(r.out).not.toContain("done   grant");
    expect(secretsIn(verdantEnv)).toEqual(before);
    const counts = await superQuery("select (select count(*) from memory.agent_bindings)::int as bindings, (select count(*) from memory.capability_grants)::int as grants", verdantDb);
    expect(counts.rows[0]).toEqual({ bindings: 2, grants: 4 });

    // A lost credential file is replaced, not duplicated; the old credential stops working.
    const credFile = path.join(path.dirname(verdantEnv.MYCOBRAIN_MEMORY_CONFIG), "credentials", "codex.credential");
    const old = fs.readFileSync(credFile, "utf8").trim();
    fs.rmSync(credFile);
    const again = await cli(verdantEnv, verdantArgs);
    expect(again.code).toBe(0);
    expect(again.out).toContain("binding codex existed without a working local credential");
    expect(fs.readFileSync(credFile, "utf8").trim()).not.toBe(old);
    const recall = await cli(verdantEnv, ["recall", "--as", "codex", "-q", "tree protection plan"]);
    expect(recall.out).toContain("tree protection plan");

    // Another business on the same database is refused.
    const other = await cli(verdantEnv, [...verdantArgs.slice(0, 6), "--business", "Someone Else Studio", "--owner", "rosa", "--template", "agency"]);
    expect(other.code).toBe(1);
    expect(other.err).toContain("already holds the memory of Verdant Grove Landscape Architecture");
  });

  it("binding add: a client-scoped agent without SQL, and the boundary holds", async () => {
    const riverton = await cli(verdantEnv, ["write", "--ref", `${STAMP}-plaza`, "--sensitivity", "normal", "--text",
      "Riverside Park plaza tree changed to eastern redbud; serviceberry is backordered.",
      "--fact-type", "assertion", "--assertion-type", "decision", "--domain", "delivery", "--house", "riverton-parks", "--event-date", "2026-10-14"]);
    expect(riverton.code).toBe(0);

    // The owner files two Maple Street facts without saying a sensitivity: an
    // ordinary decision (normal) and a budget (revenue, so internal).
    const plain = await cli(verdantEnv, ["write", "--ref", `${STAMP}-fothergilla`, "--text",
      "Maple Street HOA chose fothergilla over the ornamental pear tree for the entry garden.",
      "--fact-type", "assertion", "--assertion-type", "decision", "--domain", "delivery", "--house", "maple-street-hoa", "--event-date", "2026-10-14"]);
    expect(JSON.parse(plain.out).outcome).toBe("committed");
    const budget = await cli(verdantEnv, ["write", "--ref", `${STAMP}-maple-budget`, "--text",
      "Maple Street HOA approved an entry garden irrigation budget of $18,500.",
      "--fact-type", "assertion", "--assertion-type", "state", "--domain", "revenue", "--house", "maple-street-hoa", "--event-date", "2026-10-14"]);
    expect(JSON.parse(budget.out).outcome).toBe("committed");
    const sens = await superQuery(`select canonical_ref, sensitivity::text from memory.assertions
      where canonical_ref in ('${STAMP}-fothergilla', '${STAMP}-maple-budget') order by canonical_ref`, verdantDb);
    expect(sens.rows).toEqual([
      { canonical_ref: `${STAMP}-fothergilla`, sensitivity: "normal" },
      { canonical_ref: `${STAMP}-maple-budget`, sensitivity: "internal" },
    ]);
    const counts = await superQuery(`select count(*) filter (where a.sensitivity = 'normal')::int as normal,
        count(*) filter (where a.sensitivity = 'internal')::int as internal
      from memory.assertions a join memory.houses h on h.house_id = a.house_id
      where h.slug = 'maple-street-hoa' and a.status = 'active' and (a.effective_to is null or a.effective_to > now())`, verdantDb);
    const { normal, internal } = counts.rows[0] as { normal: number; internal: number };
    expect(internal).toBeGreaterThan(0);

    // The owner's prompt hook prefers the client the prompt names (finding 24).
    await cli(verdantEnv, ["hook", "session-start"], "{}"); // caches the catalog
    const focused = await cli(verdantEnv, ["hook", "prompt"], JSON.stringify({ prompt: "What tree are we using for the Riverton plaza, and why?" }));
    expect(focused.out).toContain("eastern redbud");
    expect(focused.out).not.toContain("fothergilla");

    const add = await cli(verdantEnv, ["binding", "add", "maple-agent", "--house", "maple-street-hoa", "--print", "--runtime", "claude-code"]);
    expect(add.err).toBe("");
    expect(add.code).toBe(0);
    // Counts only: what it can see, what stays internal, and how to widen it (finding 20).
    expect(add.out).toContain(`It can read ${normal} of the ${normal + internal} current facts in maple-street-hoa; ${internal} ${internal === 1 ? "is" : "are"} internal`);
    expect(add.out).toContain("To let it read internal facts too: mycobrain-memory binding add maple-agent --house maple-street-hoa --read internal");
    expect(add.out).not.toContain("18,500");
    expect(add.out).not.toContain("fothergilla");
    expect(add.out).toContain("provisioned binding maple-agent (audience mcp.maple-agent)");
    expect(add.out).toContain("granted read on maple-street-hoa, up to normal");
    expect(add.out).toContain("granted write on maple-street-hoa, up to normal");
    expect(add.out).toContain("mycobrain-memory hook prompt --as maple-agent");
    expect(add.out).toContain("\"MEMORY_GATEWAY_AUDIENCE\": \"mcp.maple-agent\"");
    const credFile = path.join(path.dirname(verdantEnv.MYCOBRAIN_MEMORY_CONFIG), "credentials", "maple-agent.credential");
    expect(mode(credFile)).toBe(0o600);
    for (const secret of secretsIn(verdantEnv)) expect(add.out).not.toContain(secret);
    expect(loadConfig(verdantEnv).bindings?.["maple-agent"]).toEqual({
      audience: "mcp.maple-agent", credentialRef: `file:${credFile}`, sensitivity: "normal", house: "maple-street-hoa",
    });

    const again = await cli(verdantEnv, ["binding", "add", "maple-agent", "--house", "maple-street-hoa"]);
    expect(again.code).toBe(0);
    expect(again.out).toContain("binding maple-agent exists and its credential file works");
    expect(again.out).not.toContain("granted");

    // Its writes default to its house and its cap, so a plain write lands.
    const w = await cli(verdantEnv, ["write", "--as", "maple-agent", "--ref", `${STAMP}-irrigation`, "--fact-type", "assertion",
      "--text", "Maple Street HOA capped the entry garden irrigation budget at $6,500."]);
    expect(w.err).toBe("");
    expect(JSON.parse(w.out).outcome).toBe("committed");

    const own = await cli(verdantEnv, ["--as", "maple-agent", "recall", "-q", "irrigation budget", "--format", "json"]);
    expect(own.code).toBe(0);
    expect(JSON.stringify(JSON.parse(own.out).results)).toContain("irrigation budget");
    const other = await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "plaza tree redbud serviceberry", "--format", "json"]);
    // Nothing from another client; its own client's facts (now normal by default) may match "tree".
    const otherResults = JSON.parse(other.out).results as Array<{ house: string; content: string }>;
    expect(otherResults.every((r) => r.house === "maple-street-hoa")).toBe(true);
    expect(JSON.stringify(otherResults)).not.toMatch(/redbud|serviceberry/);
    const owner = await cli(verdantEnv, ["recall", "-q", "plaza tree redbud", "--format", "json"]);
    expect(JSON.stringify(JSON.parse(owner.out).results)).toContain("eastern redbud");
    // The owner's ordinary Maple Street fact reaches Maple's agent; the budget does not.
    const shared = await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "fothergilla entry garden", "--format", "json"]);
    expect(JSON.stringify(JSON.parse(shared.out).results)).toContain("fothergilla");
    const money = await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "18,500 approved irrigation budget", "--format", "json"]);
    expect(JSON.stringify(JSON.parse(money.out).results)).not.toContain("18,500");
    // The owner shares an internal fact by superseding it with a normal copy.
    const budgetId = JSON.parse(budget.out).assertion_id as string;
    const shareIt = await cli(verdantEnv, ["write", "--ref", `${STAMP}-maple-budget`, "--supersedes", budgetId, "--supersede-reason", "shared with the client",
      "--sensitivity", "normal", "--text", "Maple Street HOA approved an entry garden irrigation budget of $18,500 (shared with the HOA).",
      "--fact-type", "assertion", "--assertion-type", "state", "--domain", "revenue", "--house", "maple-street-hoa", "--event-date", "2026-10-14"]);
    expect(JSON.parse(shareIt.out).outcome).toBe("committed");
    const nowShared = await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "18,500 approved irrigation budget", "--format", "json"]);
    expect(JSON.stringify(JSON.parse(nowShared.out).results)).toContain("shared with the HOA");

    const banner = await cli(verdantEnv, ["hook", "session-start", "--as", "maple-agent"], "{}");
    expect(banner.out).toContain("Houses: maple-street-hoa.");
    expect(banner.out).not.toContain("riverton-parks");
    expect(banner.out).not.toContain("unassigned");

    // House list: names line up even after a slug longer than 32 characters (finding 25).
    const houses = await cli(verdantEnv, ["house", "list"]);
    expect(houses.code).toBe(0);
    const rows = houses.out.trim().split("\n");
    expect(rows.some((r) => r.split("  ")[0].length > 32)).toBe(true);
    const nameAt = (r: string) => r.match(/^\S+\s{2,}/)?.[0].length ?? -1;
    expect(new Set(rows.map(nameAt)).size).toBe(1);

    const list = await cli(verdantEnv, ["binding", "list"]);
    expect(list.code).toBe(0);
    expect(list.out).toMatch(/maple-agent\s+active\s+configured here\s+read: maple-street-hoa \(normal\); write: maple-street-hoa \(normal\)/);
    expect(list.out).toMatch(/claude-code\s+active/);

    const revoke = await cli(verdantEnv, ["binding", "revoke", "maple-agent"]);
    expect(revoke.code).toBe(0);
    expect(revoke.out).toContain("revoked binding maple-agent: 1 credential(s), 2 grant(s)");
    expect(fs.existsSync(credFile)).toBe(false);
    expect(loadConfig(verdantEnv).bindings?.["maple-agent"]).toBeUndefined();
    expect((await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "irrigation"])).code).toBe(1);

    // A revoked name comes back with a new credential, not a duplicate row.
    const back = await cli(verdantEnv, ["binding", "add", "maple-agent", "--house", "maple-street-hoa"]);
    expect(back.out).toContain("re-activated revoked binding maple-agent");
    expect((await cli(verdantEnv, ["recall", "--as", "maple-agent", "-q", "irrigation budget"])).out).toContain("irrigation budget");
    expect((await cli(verdantEnv, ["binding", "revoke", "maple-agent"])).code).toBe(0);
    expect((await cli(verdantEnv, ["binding", "revoke", "never-was"])).code).toBe(1);
    expect((await cli(verdantEnv, ["binding", "add", "rosa", "--house", "maple-street-hoa"])).err).toContain("owner's own id");
    expect((await cli(verdantEnv, ["binding", "add", "ghost-agent", "--house", "no-such-house"])).err).toContain("unknown house no-such-house");
  });

  it("agency: its own houses and guidance", async () => {
    const db = track(`${STAMP}_agency`);
    const env = tempEnv({ INIT_SUPER_URL: url(db) });
    const r = await cli(env, ["init", "--yes", "--database-url-ref", "env:INIT_SUPER_URL", "--superuser-url-ref", "env:INIT_SUPER_URL",
      "--business", "Harbor & Pine Creative", "--owner", "sam", "--owner-name", "Sam", "--template", "agency",
      "--house", "juniper-bakery", "--house", "atlas-outdoor=Atlas Outdoor"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    const banner = await cli(env, ["hook", "session-start"], "{}");
    expect(banner.out).toContain("Durable memory for Sam's business");
    expect(banner.out).toContain("Worth remembering for Harbor & Pine Creative (agency):");
    expect(banner.out).toContain("- Prices quoted and prices accepted, with the date and who agreed.");
    expect(banner.out).toContain("Houses: atlas-outdoor, harbor-and-pine-creative, juniper-bakery, unassigned.");
    const w = await cli(env, ["write", "--ref", `${STAMP}-retainer`, "--text", "Juniper Bakery accepted the retainer at $4,000/month.",
      "--fact-type", "assertion", "--assertion-type", "price", "--domain", "revenue", "--house", "juniper-bakery", "--event-date", "2026-02-01"]);
    expect(w.code).toBe(0);
    const recall = await cli(env, ["recall", "-q", "Juniper Bakery retainer"]);
    expect(recall.out).toContain("$4,000/month");
  });

  it("managed Postgres: a non-superuser owner login uses extensions already in `extensions`", async () => {
    const db = `${STAMP}_managed`;
    const admin = `${db}_admin`;
    track(db, [`${db}_service`, admin]);
    // What a managed host provides: an admin login that is not a superuser but
    // bypasses RLS and creates roles, a database it owns, and pgcrypto and
    // vector already installed in the schema `extensions`.
    await superQuery(`create role "${admin}" login nosuperuser createrole bypassrls`);
    await superQuery(`create database "${db}" owner "${admin}"`);
    await superQuery("create schema extensions; create extension pgcrypto with schema extensions; create extension vector with schema extensions; grant usage on schema extensions to public", db);
    // memory_gateway already exists on this shared test cluster; on a fresh managed
    // database init creates it and administers it. Simulate that.
    await superQuery(`grant memory_gateway to "${admin}" with admin option`);
    const env = tempEnv({ INIT_ADMIN_URL: url(db, admin) });
    const r = await cli(env, ["init", "--yes", "--database-url-ref", "env:INIT_ADMIN_URL",
      "--business", "Lark Advisory", "--owner", "jo", "--template", "solo-consultant"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain(`Connected to database ${db} as ${admin}.`);
    expect(r.out).toContain("skip   extensions already live in schema extensions");
    expect(r.out).toContain(`${admin} will own the memory schema`);
    expect(loadConfig(env).ownerRole).toBeUndefined();
    const owner = await superQuery("select pg_get_userbyid(nspowner) as owner from pg_namespace where nspname = 'memory'", db);
    expect(owner.rows[0].owner).toBe(admin);
    const w = await cli(env, ["write", "--ref", `${STAMP}-rate`, "--fact-type", "lesson", "--text", "Two 90-minute workshop sessions beat one half day."]);
    expect(w.code).toBe(0);
    const banner = await cli(env, ["hook", "session-start"], "{}");
    expect(banner.out).toContain("Worth remembering for Lark Advisory (solo consultant):");
    expect(banner.out).toContain("Two 90-minute workshop sessions");
    expect((await cli(env, ["house", "add", "brightline"])).code).toBe(0);
  });

  it("a non-superuser without the extensions gets an explanation, not a half-built store", async () => {
    const db = `${STAMP}_noext`;
    const admin = `${db}_admin`;
    track(db, [admin]);
    await superQuery(`create role "${admin}" login nosuperuser createrole`);
    await superQuery(`create database "${db}" owner "${admin}"`);
    const env = tempEnv({ INIT_ADMIN_URL: url(db, admin) });
    const r = await cli(env, ["init", "--yes", "--database-url-ref", "env:INIT_ADMIN_URL", "--business", "Lark Advisory", "--owner", "jo", "--template", "solo-consultant"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("is not a superuser");
    expect(r.err).toContain("Enable pgcrypto and vector in the schema `extensions`");
    const left = await superQuery("select to_regnamespace('memory') is null as clean", db);
    expect(left.rows[0].clean).toBe(true);
    expect(fs.existsSync(env.MYCOBRAIN_MEMORY_CONFIG)).toBe(false);
  });

  it("--dry-run writes nothing, in the database or on disk", async () => {
    const db = track(`${STAMP}_dry`);
    await superQuery(`create database "${db}"`);
    const env = tempEnv({ INIT_SUPER_URL: url(db) });
    const r = await cli(env, ["init", "--dry-run", "--yes", "--database-url-ref", "env:INIT_SUPER_URL", "--superuser-url-ref", "env:INIT_SUPER_URL",
      "--business", "Verdant Grove Landscape Architecture", "--owner", "rosa", "--template", "architecture-firm", "--runtime", "claude-code,codex"]);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("dry run: nothing is written");
    expect(r.out).toContain("would  apply memory schema 0001-0011");
    expect(r.out).toContain("would  provision binding codex");
    const state = await superQuery(`select to_regnamespace('memory') is null as no_memory, to_regnamespace('extensions') is null as no_extensions,
      (select count(*) from pg_roles where rolname in ('${db}_owner', '${db}_service'))::int as roles`, db);
    expect(state.rows[0]).toEqual({ no_memory: true, no_extensions: true, roles: 0 });
    expect(fs.existsSync(path.dirname(env.MYCOBRAIN_MEMORY_CONFIG))).toBe(false);

    // A database that does not exist yet stays that way.
    const missing = `${STAMP}_dry_missing`;
    const env2 = tempEnv({ INIT_SUPER_URL: url(missing) });
    const r2 = await cli(env2, ["init", "--dry-run", "--yes", "--database-url-ref", "env:INIT_SUPER_URL", "--superuser-url-ref", "env:INIT_SUPER_URL",
      "--business", "Harbor & Pine Creative", "--owner", "sam", "--template", "agency"]);
    expect(r2.code).toBe(0);
    expect(r2.out).toContain(`would  create database ${missing}`);
    const exists = await superQuery(`select count(*)::int as n from pg_database where datname = '${missing}'`);
    expect(exists.rows[0].n).toBe(0);

    // Dry run against an initialized store: plans, changes nothing.
    const r3 = await cli(tempEnv({ INIT_SUPER_URL: url(verdantDb) }), [...verdantArgs, "--dry-run", "--house", "dry-run-only"]);
    expect(r3.code).toBe(0);
    expect(r3.out).toContain("would  add houses dry-run-only");
    const h = await superQuery("select count(*)::int as n from memory.houses where slug = 'dry-run-only'", verdantDb);
    expect(h.rows[0].n).toBe(0);
  });
});
