import { describe, expect, it } from "vitest";
import { credentialHint } from "./admin.js";
import { UsageError } from "./args.js";
import { describeGrants, planBinding } from "./bindings.js";
import { bindingDefaults, type Env } from "./config.js";
import type { Io } from "./context.js";
import { hookSnippet } from "./hooks.js";
import { commandUsage, hoistAs, run } from "./main.js";
import { renderBanner } from "./render.js";
import { renderHistory } from "./commands.js";

function io(env: Env = {}): Io & { stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return { env, stdout, stderr, out: (t) => { stdout.push(t); }, err: (t) => { stderr.push(t); }, readStdin: async () => "" };
}

describe("binding add: the rules the schema enforces, applied before the database sees them", () => {
  it("a client-scoped agent reads and writes its houses at normal by default", () => {
    const p = planBinding("maple-agent", { houses: ["maple-street-hoa"], allHouses: false, capabilities: [] });
    expect(p.audience).toBe("mcp.maple-agent");
    expect(p.grants).toEqual([
      { action: "read", house: "maple-street-hoa", cap: "normal" },
      { action: "write", house: "maple-street-hoa", cap: "normal" },
    ]);
  });

  it("repeatable --house, write none, and Dream's capabilities on every house", () => {
    const p = planBinding("viewer", { houses: ["a-house", "b-house", "a-house"], allHouses: false, write: "none", capabilities: [] });
    expect(p.grants.map((g) => `${g.action}:${g.house}`)).toEqual(["read:a-house", "read:b-house"]);
    const dream = planBinding("dream", { houses: [], allHouses: true, read: "internal", capabilities: ["propose"] });
    expect(dream.grants).toEqual([
      { action: "read", house: null, cap: "internal" },
      { action: "write", house: null, cap: "internal" },
      { action: "propose", house: null, cap: "internal" },
    ]);
  });

  it("refuses names, houses and caps the schema would reject, with a readable reason", () => {
    expect(() => planBinding("Maple Agent", { houses: ["x1"], allHouses: false, capabilities: [] })).toThrow(UsageError);
    expect(() => planBinding("m", { houses: ["x1"], allHouses: false, capabilities: [] })).toThrow(/2 to 63/);
    expect(() => planBinding("maple-agent", { houses: [], allHouses: false, capabilities: [] })).toThrow(/--house/);
    expect(() => planBinding("maple-agent", { houses: ["x1"], allHouses: true, capabilities: [] })).toThrow(/mutually exclusive/);
    expect(() => planBinding("maple-agent", { houses: ["Bad House"], allHouses: false, capabilities: [] })).toThrow(/slug/);
    expect(() => planBinding("maple-agent", { houses: ["x1"], allHouses: false, read: "normal", write: "internal", capabilities: [] }))
      .toThrow(/cannot read back/);
    expect(() => planBinding("maple-agent", { houses: ["x1"], allHouses: false, capabilities: ["owner"] })).toThrow(/propose or admin/);
  });

  it("derives a credential hint the schema accepts (^[a-z0-9_-]{4,32}$) from any valid name", () => {
    for (const name of ["ab", "dream", "maple-agent", "a".repeat(63), "x_y"]) {
      expect(credentialHint(name)).toMatch(/^[a-z0-9_-]{4,32}$/);
    }
    expect(credentialHint("maple-agent")).toBe("maple-agent");
  });

  it("describes grants for `binding list`", () => {
    expect(describeGrants([
      { action: "read", house: "maple-street-hoa", cap: "normal", entity: null },
      { action: "write", house: null, cap: "internal", entity: null },
    ])).toBe("read: maple-street-hoa (normal); write: every house (internal)");
    expect(describeGrants([])).toBe("no grants");
  });

  it("the config carries a scoped binding's write defaults", () => {
    const cfg = { bindings: { "maple-agent": { sensitivity: "normal" as const, house: "maple-street-hoa" }, "claude-code": {} } };
    expect(bindingDefaults(cfg, "maple-agent")).toEqual({ sensitivity: "normal", house: "maple-street-hoa" });
    expect(bindingDefaults(cfg, "claude-code")).toEqual({ sensitivity: "internal" });
  });

  it("hook snippets can name the binding", () => {
    const text = JSON.stringify(hookSnippet("claude-code", "mycobrain-memory", "maple-agent"));
    expect(text).toContain("mycobrain-memory hook prompt --as maple-agent");
  });

  it("binding with no action is a usage error", async () => {
    const t = io();
    expect(await run(["binding"], t)).toBe(2);
    expect(t.stderr.join("\n")).toContain("binding needs: add <name>");
  });
});

describe("a scoped binding's banner lists only what it can use", () => {
  it("no `unassigned` advice when the binding cannot write there", () => {
    const text = renderBanner({ ownerName: "Rosa", houses: ["maple-street-hoa"], entities: ["Maple Street HOA"], binding: "maple-agent" });
    expect(text).toContain("Houses: maple-street-hoa.");
    expect(text).not.toContain("unassigned");
    expect(text).toContain("This binding can write only to: maple-street-hoa.");
  });
});

describe("command line conveniences", () => {
  it("--as works before the command too", () => {
    expect(hoistAs(["--as", "maple-agent", "health"])).toEqual(["health", "--as", "maple-agent"]);
    expect(hoistAs(["--as=maple-agent", "recall", "-q", "x"])).toEqual(["recall", "--as=maple-agent", "-q", "x"]);
    expect(hoistAs(["--as", "codex", "hook", "prompt"])).toEqual(["hook", "prompt", "--as", "codex"]);
    expect(hoistAs(["recall", "--as", "codex"])).toEqual(["recall", "--as", "codex"]);
  });

  it("`<command> --help` prints that command's usage", async () => {
    const t = io();
    expect(await run(["recall", "--help"], t)).toBe(0);
    expect(t.stdout.join("\n")).toMatch(/^usage: mycobrain-memory recall\s+-q <query>/);
    expect(commandUsage("binding")).toContain("--all-houses");
    expect(commandUsage("nope")).toBeNull();
  });

  it("`--as x health` reaches health (not 'unknown command --as')", async () => {
    const t = io({ HOME: "/nonexistent-home-for-test", MYCOBRAIN_MEMORY_CONFIG: "/nonexistent-home-for-test/m.json" });
    const code = await run(["--as", "maple-agent", "health"], t);
    expect(t.stderr.join("\n")).not.toContain("unknown command");
    expect(code).not.toBe(2);
  });
});

describe("history rendering", () => {
  it("oldest first, each change with its date, successor and reason; nothing for an empty chain", () => {
    const rows = [
      { assertion_id: "0eb840fd-9598-4c74-806f-2c6d8b9ef51e", content: "Japanese maple substituted with serviceberry.", event_date: "2026-10-14",
        effective_from: null, effective_to: null, recorded_at: null, status: "superseded", house_slug: "riverton-parks", entity_name: "Riverside Park renovation",
        fact_type: "assertion", assertion_type: "decision", canonical_ref: "riverside-plaza-tree", superseded_by: "8bb87001-57a8-4d1a-93c1-c7349f04d9d2",
        superseded_at: new Date("2026-10-15T02:24:00Z"), supersede_reason: "serviceberry backordered", is_current: false },
      { assertion_id: "8bb87001-57a8-4d1a-93c1-c7349f04d9d2", content: "Eastern redbud instead.", event_date: "2026-10-14",
        effective_from: null, effective_to: null, recorded_at: null, status: "active", house_slug: "riverton-parks", entity_name: null,
        fact_type: "assertion", assertion_type: "decision", canonical_ref: "riverside-plaza-tree-v2", superseded_by: null,
        superseded_at: null, supersede_reason: null, is_current: true },
    ];
    const tz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    let text: string;
    try {
      text = renderHistory("riverside-plaza-tree", rows);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
    expect(text).toContain("History of riverside-plaza-tree (2 facts, oldest first)");
    // A change made the evening of 10-14 in Pacific time reads as that evening, with its offset (finding 25).
    expect(text).toContain('2026-10-14  superseded 2026-10-14 19:24 -07:00 by 8bb87001: "serviceberry backordered"');
    expect(text).toContain("[0eb840fd-9598-4c74-806f-2c6d8b9ef51e] house riverton-parks, entity Riverside Park renovation, ref riverside-plaza-tree");
    expect(text).toContain("2026-10-14  current\n  Eastern redbud instead.");
    expect(renderHistory("x", [])).toBe("");
  });
});
