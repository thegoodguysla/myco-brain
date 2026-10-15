/**
 * The worker end to end against a throwaway portable-memory database.
 *
 * Build one with the schema's own verifier (acme-studio fixture: owner alex;
 * houses acme-studio, client-a, unassigned):
 *
 *   cd memory-schema && PGHOST=127.0.0.1 PGPORT=<port> KEEP_DATABASE=1 SKIP_MCP=1 ./verify.sh
 *
 * then export the three PORTABLE_MEMORY_E2E_* values it prints and run
 * `npm run test:e2e:memory-cli`. This suite also needs the schema owner, to
 * provision a dream and a review binding and two client entities; it uses
 * PORTABLE_MEMORY_E2E_ADMIN_URL, or the verifier's fixed owner role
 * (memory_admin_verify) on the same database.
 *
 * Every model is a fake that returns fixed facts. Nothing here runs a real
 * `claude` or `codex`, calls an API, or installs a service. It refuses any
 * database whose name does not contain "verify".
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { saveConfig, type Env } from "../config.js";
import type { Io } from "../context.js";
import { buildWriteRequest } from "../commands.js";
import { recordMemory } from "../gateway.js";
import { enqueueHarvest } from "../hooks.js";
import { run } from "../main.js";
import { readSlice, walkCorpus, type AtomRow } from "./corpus.js";
import { makeLogger } from "./log.js";
import type { ModelProvider } from "./model.js";
import { cmdDream, readState, runWorker } from "./worker.js";

const URL_ = process.env.PORTABLE_MEMORY_E2E_URL;
const CRED = process.env.PORTABLE_MEMORY_E2E_CREDENTIAL;
const AUD = process.env.PORTABLE_MEMORY_E2E_AUDIENCE;
const enabled = Boolean(URL_ && CRED && AUD);
if (enabled && !/verify/.test(new URL(URL_ as string).pathname)) {
  throw new Error("PORTABLE_MEMORY_E2E_URL must name a throwaway *verify* database");
}
function adminUrl(): string {
  if (process.env.PORTABLE_MEMORY_E2E_ADMIN_URL) return process.env.PORTABLE_MEMORY_E2E_ADMIN_URL;
  const u = new URL(URL_ as string);
  u.username = "memory_admin_verify";
  u.password = "verify";
  return u.toString();
}

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const STAMP = `w${Date.now().toString(36)}`;
const DREAM = { name: `dream-${STAMP}`, cred: `dream-credential-${STAMP}-0123456789abcdef`, aud: `mcp.dream.${STAMP}` };
const REVIEW = { name: `review-${STAMP}`, cred: `review-credential-${STAMP}-0123456789abcdef`, aud: `mcp.review.${STAMP}` };

const FACTS = {
  swap: `Cedar Hollow Estates (${STAMP}) chose six serviceberry over river birch for the courtyard on 2026-10-12, cutting the nursery order from $18,400 to $17,740.`,
  pdf: `Cedar Hollow Estates (${STAMP}) wants every planting change sent as a marked-up PDF, never as a spreadsheet, as of 2026-10-12.`,
  lesson: `Rainline RX-12 irrigation controllers (${STAMP}) number zones from 1 after the October 2026 firmware update, so scheduler filters must read zone_count from the export header.`,
  ambiguous: `Northwind Labs (${STAMP}) asked for a quote on a rooftop meadow to be delivered by November 2026.`,
  budget: `Marsh Lane Park (${STAMP}) has a controller replacement budget capped at $9,500, so no RX-12 upgrade is planned before 2028.`,
};

class FakeModel implements ModelProvider {
  readonly name = "fake" as const;
  prompts: string[] = [];
  constructor(private readonly answer: (prompt: string) => string) {}
  async complete(prompt: string) {
    this.prompts.push(prompt);
    return { text: this.answer(prompt) };
  }
}

const harvestModel = () => new FakeModel((prompt) => {
  if (prompt.includes("serviceberry")) {
    return JSON.stringify([
      { slug: "serviceberry-swap", text: FACTS.swap, kind: "business", entity: "Cedar Hollow Estates", house: "client-a",
        event_date: "2026-10-12", domain: "delivery", assertion_type: "decision" },
      { slug: "pdf-only", text: FACTS.pdf, kind: "business", entity: "Cedar Hollow Estates", house: "client-a",
        event_date: "2026-10-12", domain: "relationship", assertion_type: "preference" },
      { slug: "rooftop-quote", text: FACTS.ambiguous, kind: "business", entity: "Northwind Labs", house: null,
        event_date: null, domain: "revenue", assertion_type: "commitment" },
    ]);
  }
  if (prompt.includes("zone 7")) {
    return JSON.stringify([
      { slug: "rx12-zones", text: FACTS.lesson, kind: "lesson", entity: null, event_date: "2026-10-12", domain: "systems", assertion_type: "lesson" },
      { slug: "controller-budget", text: FACTS.budget, kind: "business", entity: "Marsh Lane Park", house: "client-a",
        event_date: "2026-10-12", domain: "revenue", assertion_type: "price" },
    ]);
  }
  return "[]";
});

const BRIEF = `## Where it stands\nCedar Hollow Estates (${STAMP}) is an active courtyard client. The planting plan swapped river birch for serviceberry on 2026-10-12.\n\n## Money\nThe nursery order fell from $18,400 to $17,740.`;
const dreamModel = () => new FakeModel((prompt) => {
  if (!prompt.includes("standing brief")) return "[]"; // duplicate and conflict pairs: judged not the same, not contradictory
  if (prompt.includes(FACTS.swap)) return BRIEF;
  return `## Where it stands\nA client of the studio (${STAMP}). The recorded facts cover scheduling, budget and site constraints in October 2026.`;
});

interface TestIo extends Io { stdout: string[]; stderr: string[]; text(): string }

function makeIo(env: Env): TestIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env, stdout, stderr,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => "",
    exit: () => undefined,
    fetchImpl: async () => { throw new Error("no network in e2e"); },
    text: () => stdout.join("\n"),
  };
}

let admin: pg.Client;
let env: Env & { HOME: string };
const logLines: string[] = [];
const log = makeLogger((l) => logLines.push(l));
const dreamCreds = { credential: DREAM.cred, audience: DREAM.aud };

async function current(filter: (r: AtomRow) => boolean): Promise<AtomRow[]> {
  const db = new pg.Client({ connectionString: URL_ });
  await db.connect();
  try {
    const walk = await walkCorpus(db, dreamCreds, ["acme-studio", "client-a", "unassigned"]);
    return walk.rows.filter(filter);
  } finally {
    await db.end();
  }
}

describe.skipIf(!enabled)("mycobrain-memory worker against the acme-studio fixture", () => {
  beforeAll(async () => {
    admin = new pg.Client({ connectionString: adminUrl() });
    await admin.connect();
    for (const b of [DREAM, REVIEW]) {
      const r = await admin.query("select memory.provision_binding($1, $1, $2, extensions.crypt($3, extensions.gen_salt('bf')), 'worker-e2e') as id",
        [b.name, b.aud, b.cred]);
      const actions = b === DREAM ? ["read", "write", "propose"] : ["admin"];
      for (const action of actions) {
        await admin.query("select memory.grant_capability($1, $2, memory.owner_principal(), null, null, null, null, 'internal', 'worker e2e')",
          [r.rows[0].id, action]);
      }
    }
    for (const name of ["Cedar Hollow Estates", "Marsh Lane Park"]) {
      await admin.query(`insert into memory.entities (tenant_id, canonical_name, entity_kind)
        values (memory.instance_tenant_id(), $1, 'client') on conflict do nothing`, [name]);
      await admin.query(`insert into memory.entity_house_assignments (tenant_id, entity_id, house_id, effective_from, recorded_by)
        select e.tenant_id, e.entity_id, h.house_id, now() - interval '1 day', memory.owner_principal()
          from memory.entities e join memory.houses h on h.tenant_id = e.tenant_id and h.slug = 'client-a'
         where e.canonical_name = $1 and e.entity_kind = 'client'
           and not exists (select 1 from memory.entity_house_assignments a where a.entity_id = e.entity_id)`, [name]);
    }

    const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-worker-e2e-"));
    env = {
      HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin",
      MYCOBRAIN_MEMORY_CONFIG: path.join(home, "memory.json"), MYCOBRAIN_STATE_DIR: path.join(home, "state"),
      E2E_CRED: CRED, E2E_DREAM_CRED: DREAM.cred, E2E_REVIEW_CRED: REVIEW.cred, E2E_ADMIN_URL: adminUrl(),
    };
    saveConfig(env, {
      databaseUrl: URL_,
      binding: "claude-code",
      bindings: {
        "claude-code": { audience: AUD, credentialRef: "env:E2E_CRED" },
        [DREAM.name]: { audience: DREAM.aud, credentialRef: "env:E2E_DREAM_CRED" },
        [REVIEW.name]: { audience: REVIEW.aud, credentialRef: "env:E2E_REVIEW_CRED" },
      },
      ownerName: "Rosa",
      primaryHouse: "acme-studio",
      entities: ["Cedar Hollow Estates", "Marsh Lane Park"],
      harvest: { provider: "claude-cli", discoverCodexSessions: false },
      embed: { binding: DREAM.name },
      dream: {
        enabled: true, binding: DREAM.name, reviewBinding: REVIEW.name, minAtoms: 2, maxPerKind: 1000, queueCeiling: 1000,
      },
      backup: { databaseUrlRef: "env:E2E_ADMIN_URL", keep: 1 },
    });
  });

  afterAll(async () => {
    await admin?.end();
  });

  it("harvests queued Claude Code and Codex sessions through the gateway, with the database's houses and entities", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-transcripts-"));
    const claude = path.join(dir, `${STAMP}-claude.jsonl`);
    const codex = path.join(dir, `${STAMP}-codex.jsonl`);
    fs.copyFileSync(path.join(FIXTURES, "claude-code-session.jsonl"), claude);
    fs.copyFileSync(path.join(FIXTURES, "codex-session.jsonl"), codex);
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    enqueueHarvest(queue, { transcript: claude, session: "3f9c2a71-5b4e-4d2a-9e10-7c6b8a1d2e33", runtime: "claude-code", cwd: "", reason: "", queued_at: "" });
    enqueueHarvest(queue, { transcript: codex, session: "0199f2c4-8a7d-7e21-b3c5-91d0e4f6a8b2", runtime: "codex", cwd: "", reason: "", queued_at: "" });

    const model = harvestModel();
    const io = makeIo(env);
    expect(await runWorker(io, { once: true, only: ["harvest"], signal: new AbortController().signal }, { harvestModel: model, log })).toBe(0);
    const state = readState(env.MYCOBRAIN_STATE_DIR as string).tasks.harvest!;
    expect(state).toMatchObject({ last_outcome: "ok" });
    expect(state.last_counts).toMatchObject({ harvested: 2, facts_extracted: 5, facts_written: 5, facts_refused: 0, still_queued: 0 });

    // The prompt names the store's own houses and the configured entities, never anyone else's.
    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[0]).toContain("one of [acme-studio, client-a, unassigned]");
    expect(model.prompts[0]).toContain('"Cedar Hollow Estates"');
    expect(model.prompts[0]).toContain("worked for Rosa");

    const rows = await current((r) => r.content.includes(STAMP));
    const by = (text: string) => rows.find((r) => r.content === text);
    // The gateway assigns attestation and authority; the harvester does not.
    for (const r of rows) expect(r).toMatchObject({ attestation: "reported", authority_rank: 2 });
    expect(by(FACTS.swap)).toMatchObject({ entity_name: "Cedar Hollow Estates", house_slug: "client-a", fact_type: "assertion", assertion_type: "decision" });
    expect(by(FACTS.pdf)).toMatchObject({ entity_name: "Cedar Hollow Estates", assertion_type: "preference" });
    expect(by(FACTS.lesson)).toMatchObject({ fact_type: "lesson", house_slug: "acme-studio", entity_name: null });
    expect(by(FACTS.budget)).toMatchObject({ entity_name: "Marsh Lane Park", house_slug: "client-a" });
    // An ambiguous entity is not guessed: the fact is kept, filed unassigned, and its text names the company.
    expect(by(FACTS.ambiguous)).toMatchObject({ entity_name: null, house_slug: "unassigned" });
    expect(fs.readFileSync(queue, "utf8").trim()).toBe("");

    // A finished session is not read twice.
    const again = harvestModel();
    expect(await runWorker(makeIo(env), { once: true, only: ["harvest"], signal: new AbortController().signal }, { harvestModel: again, log })).toBe(0);
    expect(again.prompts).toHaveLength(0);
  });

  it("backfills embeddings with a fake embedder, then has nothing left to do", async () => {
    let calls = 0;
    const embedder = {
      provider: "fake-e2e", model: `fake-${STAMP}`, dimensions: 768,
      embedDocuments: async (texts: string[]) => { calls++; return texts.map((_, i) => Array.from({ length: 768 }, (__, j) => ((i + j) % 11) / 10)); },
    };
    expect(await runWorker(makeIo(env), { once: true, only: ["embed"], signal: new AbortController().signal }, { embedder, log })).toBe(0);
    const first = readState(env.MYCOBRAIN_STATE_DIR as string).tasks.embed!;
    expect(first.last_outcome).toBe("ok");
    expect(first.last_counts.embedded).toBeGreaterThanOrEqual(5);
    expect(first.last_counts.still_missing).toBe(0);
    expect(calls).toBeGreaterThan(0);

    expect(await runWorker(makeIo(env), { once: true, only: ["embed"], signal: new AbortController().signal }, { embedder, log })).toBe(0);
    expect(readState(env.MYCOBRAIN_STATE_DIR as string).tasks.embed!.last_counts.embedded).toBe(0);

    const down = { ...embedder, embedDocuments: async () => null };
    const db = new pg.Client({ connectionString: URL_ });
    await db.connect();
    await recordMemory(db, dreamCreds, buildWriteRequest({
      text: `Embed outage check ${STAMP}: the lesson that arrives while the embedder is down waits for the next run.`,
      binding: DREAM.name, factType: "lesson", assertionType: "lesson", domain: "systems", sourceKind: "manual",
      supersedeReason: "x", volatility: "slow", sensitivity: "internal", house: "acme-studio",
    }, new Date()));
    await db.end();
    expect(await runWorker(makeIo(env), { once: true, only: ["embed"], signal: new AbortController().signal }, { embedder: down, log })).toBe(0);
    expect(readState(env.MYCOBRAIN_STATE_DIR as string).tasks.embed).toMatchObject({ last_outcome: "skipped", last_error: "embedder unreachable" });
  });

  let dupIds: string[] = [];
  let staleId = "";

  it("Dream proposes duplicates, staleness and a dossier, and applies nothing", async () => {
    const db = new pg.Client({ connectionString: URL_ });
    await db.connect();
    // Two copies of one fact from different sources (a CLI write keys on the text,
    // so the second copy is written with its own source and idempotency key).
    const base = {
      text: `Marsh Lane Park (${STAMP}) watering must end by 6 a.m. under the city's irrigation rule.`,
      binding: DREAM.name, factType: "assertion", assertionType: "attribute", domain: "delivery", sourceKind: "manual",
      supersedeReason: "x", volatility: "slow", sensitivity: "internal", house: "client-a", entity: "Marsh Lane Park",
      entityKind: "client", eventDate: "2026-10-12",
    };
    const a = buildWriteRequest(base, new Date());
    const b = { ...buildWriteRequest(base, new Date()), idem: `e2e-copy:${STAMP}`, source_ref: `e2e/${STAMP}/copy`, digest_hex: a.digest_hex };
    dupIds = [(await recordMemory(db, dreamCreds, a)).assertion_id, (await recordMemory(db, dreamCreds, b)).assertion_id];
    expect(new Set(dupIds).size).toBe(2);
    staleId = (await recordMemory(db, dreamCreds, buildWriteRequest({
      ...base, text: `Marsh Lane Park (${STAMP}) has an open quote for mulch delivery at $1,250, valid while stock lasts.`,
      assertionType: "price", volatility: "perishable",
    }, new Date()))).assertion_id;
    await db.end();

    const model = dreamModel();
    const io = makeIo(env);
    const later = () => new Date(Date.now() + 30 * 86_400_000);
    expect(await runWorker(io, { once: true, only: ["dream"], signal: new AbortController().signal }, { dreamModel: model, log, now: later })).toBe(0);
    const state = readState(env.MYCOBRAIN_STATE_DIR as string).tasks.dream!;
    expect(state.last_outcome).toBe("ok");
    expect(state.last_counts["proposed.dossier"]).toBeGreaterThanOrEqual(1);
    expect(state.last_counts["proposed.duplicate"]).toBeGreaterThanOrEqual(1);
    expect(state.last_counts["proposed.staleness"]).toBeGreaterThanOrEqual(1);
    expect(model.prompts.some((p) => p.includes("standing brief") && p.includes(FACTS.swap))).toBe(true);

    // Nothing auto-applies: no dossier exists for the entity until a person approves one.
    const db2 = new pg.Client({ connectionString: URL_ });
    await db2.connect();
    const dossiers = await readSlice(db2, dreamCreds, { entity: "Cedar Hollow Estates", entityKind: "client", factType: "dossier" });
    await db2.end();
    expect(dossiers.filter((r) => r.content.includes(STAMP))).toHaveLength(0);
    // Both copies are still current.
    expect((await current((r) => dupIds.includes(r.assertion_id))).length).toBe(2);
  });

  it("review lists, approves (writing the dossier) and rejects; the proposer cannot review", async () => {
    const list = makeIo(env);
    expect(await run(["review", "list", "--format", "json"], list)).toBe(0);
    const open = JSON.parse(list.text()) as Array<{ proposal_id: string; proposal_kind: string; proposed_payload: Record<string, unknown> }>;
    const dossier = open.find((p) => p.proposal_kind === "dossier" && p.proposed_payload.content === BRIEF);
    const duplicate = open.find((p) => p.proposal_kind === "duplicate" && [p.proposed_payload.survivor, ...(p.proposed_payload.redundant as string[])].sort().join() === [...dupIds].sort().join());
    const stale = open.find((p) => p.proposal_kind === "staleness" && (p.proposed_payload.assertions as string[]).includes(staleId));
    expect(dossier && duplicate && stale).toBeTruthy();

    const text = makeIo(env);
    expect(await run(["review", "list", "--kind", "dossier"], text)).toBe(0);
    expect(text.text()).toContain(dossier!.proposal_id.slice(0, 8));

    // The dream binding proposes but holds no admin, so it cannot approve its own work.
    const self = makeIo(env);
    expect(await run(["review", "approve", dossier!.proposal_id, "--as", DREAM.name], self)).toBe(1);

    const approve = makeIo(env);
    expect(await run(["review", "approve", dossier!.proposal_id.slice(0, 10), "--note", "reads right"], approve)).toBe(0);
    const applied = JSON.parse(approve.text());
    expect(applied).toMatchObject({ kind: "dossier", decision: "approved", written: true });
    const db = new pg.Client({ connectionString: URL_ });
    await db.connect();
    const live = (await readSlice(db, dreamCreds, { entity: "Cedar Hollow Estates", entityKind: "client", factType: "dossier", limit: 1 }))[0];
    await db.end();
    expect(live).toMatchObject({ assertion_id: applied.assertion_id, content: BRIEF, attestation: "derived", authority_rank: 1 });

    const dup = makeIo(env);
    expect(await run(["review", "approve", duplicate!.proposal_id], dup)).toBe(0);
    expect(JSON.parse(dup.text())).toMatchObject({ decision: "approved", merge: expect.stringContaining("pending") });
    expect((await current((r) => dupIds.includes(r.assertion_id))).length).toBe(2);

    expect(await run(["review", "reject", stale!.proposal_id], makeIo(env))).toBe(2); // a rejection needs a note
    expect(await run(["review", "reject", stale!.proposal_id, "--note", "quote was confirmed by phone"], makeIo(env))).toBe(0);
    const rejected = makeIo(env);
    await run(["review", "list", "--status", "rejected", "--kind", "staleness", "--format", "json"], rejected);
    expect(JSON.parse(rejected.text()).map((p: { proposal_id: string }) => p.proposal_id)).toContain(stale!.proposal_id);
  });

  it("a second Dream pass over unchanged facts proposes nothing new, and a dry run proposes nothing at all", async () => {
    const model = dreamModel();
    const later = () => new Date(Date.now() + 30 * 86_400_000);
    expect(await runWorker(makeIo(env), { once: true, only: ["dream"], signal: new AbortController().signal }, { dreamModel: model, log, now: later })).toBe(0);
    const counts = readState(env.MYCOBRAIN_STATE_DIR as string).tasks.dream!.last_counts;
    expect(counts.unchanged).toBeGreaterThanOrEqual(1);
    expect(model.prompts.some((p) => p.includes("standing brief") && p.includes(FACTS.swap))).toBe(false);

    const before = makeIo(env);
    await run(["review", "list", "--status", "all", "--limit", "200", "--format", "json"], before);
    const dry = makeIo(env);
    expect(await cmdDream(dry, ["--dry-run"], { dreamModel: model, log })).toBe(0);
    expect(JSON.parse(dry.stdout[dry.stdout.length - 1])).toMatchObject({ outcome: "ok", dry_run: 1 });
    const after = makeIo(env);
    await run(["review", "list", "--status", "all", "--limit", "200", "--format", "json"], after);
    expect(JSON.parse(after.text()).length).toBe(JSON.parse(before.text()).length);
  });

  it("backs up the memory schema with rotation", async () => {
    const first = makeIo(env);
    const code = await run(["backup"], first);
    if (code !== 0 && /pg_dump is not installed/.test(first.stderr.join(""))) return; // client tools absent: covered by unit tests
    expect(code).toBe(0);
    const r1 = JSON.parse(first.text());
    expect(r1).toMatchObject({ outcome: "written", kept: 1 });
    expect(fs.statSync(r1.file).size).toBeGreaterThan(1000);
    expect(fs.statSync(r1.file).mode & 0o777).toBe(0o600);
    await new Promise((r) => setTimeout(r, 1100));
    const second = makeIo(env);
    expect(await run(["backup"], second)).toBe(0);
    expect(JSON.parse(second.text())).toMatchObject({ outcome: "written", kept: 1, removed: 1 });
    expect(fs.existsSync(r1.file)).toBe(false);
    expect(first.text() + second.text()).not.toContain("verify@");
  });

  it("health shows the worker's last runs and queue depths", async () => {
    const io = makeIo(env);
    expect(await run(["health"], io)).toBe(0);
    const worker = JSON.parse(io.text()).worker;
    expect(worker).toMatchObject({ running: false, harvest_queue_depth: 0, outbox_depth: 0, dream_enabled: true });
    expect(worker.tasks.harvest.last_outcome).toBe("ok");
    expect(worker.tasks.dream.last_outcome).toBe("ok");
  });

  it("never wrote fact text, transcript text or a credential to the worker log", () => {
    const all = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(5);
    for (const text of Object.values(FACTS)) expect(all).not.toContain(text.slice(0, 40));
    for (const word of ["serviceberry", "Rainline", "Cedar Hollow", "Marsh Lane", "zone 7", BRIEF.slice(0, 30)]) expect(all).not.toContain(word);
    for (const secret of [CRED as string, DREAM.cred, REVIEW.cred, "verify@"]) expect(all).not.toContain(secret);
  });
});
