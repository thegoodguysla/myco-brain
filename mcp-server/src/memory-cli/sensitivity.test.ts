/**
 * Finding 20 of the second 1.3 stranger test: a client-scoped binding must see
 * the ordinary facts the owner's agents filed about its client. No database,
 * no real model, nothing outside a temp HOME.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { visibilityLines } from "./bindings.js";
import { cmdWrite } from "./commands.js";
import { saveConfig, type Env } from "./config.js";
import type { Io, Session } from "./context.js";
import type { DbHandle } from "./db.js";
import { Outbox } from "./outbox.js";
import { renderBanner } from "./render.js";
import { chooseSensitivity } from "./sensitivity.js";
import { extractionPrompt, parseCandidates, writeCandidate, type Candidate, type HarvestCatalog } from "./worker/harvest.js";

function makeIo(env: Env): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env, stdout, stderr,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => "",
    exit: () => undefined,
  };
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-stranger-fix-"));
}

const DEAD_DB_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";

// ── finding 20: sensitivity per fact ────────────────────────────────────────

describe("sensitivity rule (finding 20)", () => {
  it("money and private matters are internal; ordinary facts are normal", () => {
    expect(chooseSensitivity({ domain: "delivery", assertionType: "decision", factType: "assertion" })).toBe("normal");
    expect(chooseSensitivity({ domain: "systems", assertionType: "lesson", factType: "lesson" })).toBe("normal");
    expect(chooseSensitivity({ domain: "revenue", assertionType: "state", factType: "assertion" })).toBe("internal");
    expect(chooseSensitivity({ domain: "personal", assertionType: "state", factType: "assertion" })).toBe("internal");
    expect(chooseSensitivity({ domain: "delivery", assertionType: "price", factType: "assertion" })).toBe("internal");
    expect(chooseSensitivity({ domain: "delivery", assertionType: "decision", factType: "pricing_outcome" })).toBe("internal");
    expect(chooseSensitivity({ domain: "delivery", assertionType: "decision", factType: "assertion", flagged: true })).toBe("internal");
  });

  it("a binding capped at normal always writes normal", () => {
    expect(chooseSensitivity({ domain: "revenue", assertionType: "price", flagged: true, cap: "normal" })).toBe("normal");
  });
});

function ownerEnv(): Env & { HOME: string } {
  const home = tempHome();
  const env = {
    HOME: home, TEST_CRED: "test-credential-value", MYCOBRAIN_MEMORY_NO_RETRY: "1",
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, "config", "memory.json"), MYCOBRAIN_STATE_DIR: path.join(home, "state"),
  };
  saveConfig(env, {
    databaseUrl: DEAD_DB_URL, binding: "claude-code",
    bindings: {
      "claude-code": { audience: "mcp.claude", credentialRef: "env:TEST_CRED" },
      "maple-agent": { audience: "mcp.maple-agent", credentialRef: "env:TEST_CRED", sensitivity: "normal", house: "maple-street-hoa" },
    },
  });
  return env;
}

/** Write with the store down, and read back the sensitivity the outbox queued. */
async function queuedSensitivity(env: Env, argv: string[]): Promise<string> {
  const io = makeIo(env);
  expect(await cmdWrite(io, argv)).toBe(75);
  const box = new Outbox(env.MYCOBRAIN_STATE_DIR as string);
  const ref = JSON.parse(io.stdout[0]).ref as string;
  const op = box.all().find((o) => o.request.canonical_ref === ref);
  return op!.request.sensitivity;
}

describe("`write` picks sensitivity per fact (finding 20)", () => {
  it("an ordinary client fact is normal, a budget is internal, and --sensitivity wins", async () => {
    const env = ownerEnv();
    const base = ["--fact-type", "assertion", "--house", "maple-street-hoa"];
    expect(await queuedSensitivity(env, ["--ref", "a", "--text", "Fothergilla for the entry bed.", ...base,
      "--assertion-type", "decision", "--domain", "delivery"])).toBe("normal");
    expect(await queuedSensitivity(env, ["--ref", "b", "--text", "Irrigation budget is $18,500.", ...base,
      "--assertion-type", "state", "--domain", "revenue"])).toBe("internal");
    expect(await queuedSensitivity(env, ["--ref", "c", "--text", "Quote sent at $4,200.", ...base,
      "--assertion-type", "price", "--domain", "delivery"])).toBe("internal");
    expect(await queuedSensitivity(env, ["--ref", "d", "--text", "The board chair is stepping down.", ...base,
      "--assertion-type", "state", "--domain", "relationship", "--sensitivity", "internal"])).toBe("internal");
    expect(await queuedSensitivity(env, ["--ref", "e", "--text", "A lesson about the CLI."])).toBe("normal");
  });

  it("a client-scoped binding still writes normal, even for money", async () => {
    const env = ownerEnv();
    expect(await queuedSensitivity(env, ["--as", "maple-agent", "--ref", "f", "--text", "Irrigation budget is $18,500.",
      "--fact-type", "assertion", "--assertion-type", "state", "--domain", "revenue"])).toBe("normal");
  });
});

describe("harvest asks for, and honors, a sensitivity flag (finding 20)", () => {
  const cat = { ownerName: "Rosa", houses: ["maple-street-hoa", "unassigned"], entities: ["Maple Street entry garden"] };

  it("the prompt asks for `sensitive` with the money-and-private rule", () => {
    const p = extractionPrompt(cat, 8);
    expect(p).toContain('"sensitive": true or false');
    expect(p).toMatch(/"sensitive" is true for money \(prices, quotes, budgets/);
    expect(p).toMatch(/private matters/);
  });

  it("parses the flag; missing or odd values are false", () => {
    const text = (s: string) => `Maple Street HOA ${s}, recorded on 2026-10-14 for the entry garden.`;
    const out = parseCandidates(JSON.stringify([
      { slug: "a", text: text("chose fothergilla"), kind: "business", domain: "delivery", assertion_type: "decision", sensitive: false },
      { slug: "b", text: text("irrigation budget is $18,500"), kind: "business", domain: "delivery", assertion_type: "state", sensitive: true },
      { slug: "c", text: text("board prefers no thorns"), kind: "business", domain: "delivery", assertion_type: "preference" },
      { slug: "d", text: text("quote accepted"), kind: "business", domain: "delivery", assertion_type: "state", sensitive: "true" },
    ]), cat, 8);
    expect(out.facts?.map((f) => f.sensitive)).toEqual([false, true, false, true]);
  });

  function fakeDb(): { db: DbHandle; params: unknown[][] } {
    const params: unknown[][] = [];
    const db = {
      query: async (_sql: string, p: unknown[]) => {
        params.push(p);
        return { rows: [{ assertion_id: "00000000-0000-0000-0000-000000000001", receipt_id: null, created: true, superseded_assertion_id: null }] };
      },
      close: async () => undefined,
    } as unknown as DbHandle;
    return { db, params };
  }

  function fact(over: Partial<Candidate>): Candidate {
    return {
      slug: "x", text: "Maple Street HOA chose fothergilla for the entry bed on 2026-10-14.", kind: "business", entity: null,
      house: "maple-street-hoa", event_date: "2026-10-14", domain: "delivery", assertion_type: "decision", sensitive: false, ...over,
    };
  }

  async function writtenSensitivity(f: Candidate, bindingCfg: Record<string, unknown> = {}): Promise<unknown> {
    const { db, params } = fakeDb();
    const s = {
      cfg: { bindings: { "claude-code": { audience: "mcp.claude", ...bindingCfg } } },
      binding: { binding: "claude-code" },
      creds: { credential: "c", audience: "mcp.claude" },
      url: DEAD_DB_URL,
    } as unknown as Session;
    const cat: HarvestCatalog = { ownerName: null, houses: ["maple-street-hoa"], entities: [], placements: new Map() };
    expect(await writeCandidate(db, s, f, cat, { runtime: "claude-code", session: "s1", locator: "/t.jsonl", sourceKind: "transcript", now: new Date() }))
      .toBe("written");
    return params[0][21]; // $22::memory.sensitivity_kind
  }

  it("writes an ordinary client fact normal, and money or a flagged fact internal", async () => {
    expect(await writtenSensitivity(fact({}))).toBe("normal");
    expect(await writtenSensitivity(fact({ domain: "revenue", assertion_type: "state" }))).toBe("internal");
    expect(await writtenSensitivity(fact({ assertion_type: "price" }))).toBe("internal");
    expect(await writtenSensitivity(fact({ sensitive: true }))).toBe("internal");
    expect(await writtenSensitivity(fact({ sensitive: true }), { sensitivity: "normal" })).toBe("normal");
  });
});

describe("binding add reports what the new binding can see (finding 20)", () => {
  it("counts only, with the way to widen it when internal facts exist", () => {
    const lines = visibilityLines({ name: "maple-agent", houses: ["maple-street-hoa"], read: "normal" }, { normal: 1, internal: 3 });
    expect(lines[0]).toBe("It can read 1 of the 4 current facts in maple-street-hoa; 3 are internal (money and private matters) and stay with the owner.");
    expect(lines[1]).toBe("To let it read internal facts too: mycobrain-memory binding add maple-agent --house maple-street-hoa --read internal");
    expect(visibilityLines({ name: "m", houses: ["h"], read: "normal" }, { normal: 2, internal: 0 })).toHaveLength(1);
    expect(visibilityLines({ name: "dream", houses: null, read: "internal" }, { normal: 2, internal: 5 }))
      .toEqual(["It can read all 7 current facts in every house."]);
  });
});

describe("owner banner says when to write internal (finding 20)", () => {
  const base = { ownerName: "Rosa", houses: ["maple-street-hoa", "unassigned"], entities: [], binding: "claude-code" };
  it("an owner agent is told; a scoped agent is not", () => {
    expect(renderBanner({ ...base, canWriteInternal: true })).toContain("add `--sensitivity internal`");
    expect(renderBanner({ ...base, canWriteInternal: false })).not.toContain("--sensitivity internal");
  });
});
