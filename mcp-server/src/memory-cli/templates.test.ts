/**
 * Templates, the custom interview, and the parts of init that need no
 * database. Nothing here reads process.env or touches a real config.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseHouse, slugify } from "./admin.js";
import { parseArgs } from "./args.js";
import { saveConfig, type Env } from "./config.js";
import type { Io } from "./context.js";
import { templateGuidance } from "./hooks.js";
import { buildPlan, roleFor, scramVerifier } from "./init.js";
import { templateFromAnswers } from "./interview.js";
import { run } from "./main.js";
import { renderBanner } from "./render.js";
import {
  activeTemplate, builtinTemplateDir, builtinTemplateIds, exampleCommand, loadTemplate, readTemplateFile,
  renderTemplateGuidance, TemplateError, validateTemplate,
} from "./templates.js";

function makeIo(env: Env, answers: string[] | null = null) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: Io & { text(): string; errText(): string } = {
    env,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => "",
    exit: () => undefined,
    text: () => stdout.join("\n"),
    errText: () => stderr.join("\n"),
  };
  if (answers) io.prompt = async () => answers.shift() ?? "";
  return io;
}

function tempEnv(): Env & { HOME: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-template-test-"));
  return { HOME: home, MYCOBRAIN_MEMORY_CONFIG: path.join(home, "config", "memory.json"), MYCOBRAIN_STATE_DIR: path.join(home, "state") };
}

// Business and client names are checked by scripts/privacy-scan.mjs (hashed denylist), so they are
// never spelled out here. This catches the generic leaks: personal paths and private source labels.
const PRIVATE = /mem0|claude_cowork|otter|wispr|paperclip|buzz|command_center|\/Users\//i;

describe("built-in templates", () => {
  it("ships agency, design studio, architecture firm, solo consultant and custom", () => {
    expect(builtinTemplateIds()).toEqual(["agency", "architecture-firm", "design-studio", "solo-consultant", "custom"]);
  });

  for (const id of ["agency", "architecture-firm", "design-studio", "solo-consultant", "custom"]) {
    it(`${id} validates, matches its file name and names no real business`, () => {
      const file = path.join(builtinTemplateDir(), `${id}.json`);
      const raw = fs.readFileSync(file, "utf8");
      const t = readTemplateFile(file);
      expect(t.id).toBe(id);
      expect(t.worthRemembering.length).toBeGreaterThan(2);
      expect(t.entityKinds.map((k) => k.kind)).toContain(id === "solo-consultant" ? "engagement" : "client");
      expect(raw).not.toMatch(PRIVATE);
      expect(raw).not.toContain("—");
      for (const ex of t.exampleWrites) {
        expect(exampleCommand(ex, "claude-code", "client-a")).toMatch(/^mycobrain-memory write --as claude-code --ref <stable-slug> --text "/);
      }
    });
  }

  it("covers landscape architecture in the architecture template", () => {
    const t = loadTemplate("architecture-firm").template;
    expect(t.label.toLowerCase()).toContain("landscape");
    expect(t.entityKinds.map((k) => k.kind)).toEqual(expect.arrayContaining(["project", "site", "jurisdiction", "consultant"]));
  });

  it("refuses an invalid template with a readable reason", () => {
    const good = loadTemplate("agency").template;
    expect(() => validateTemplate({ ...good, domain: "x" }, "t.json")).toThrow(TemplateError);
    expect(() => validateTemplate({ ...good, houseStrategy: "per_room" }, "t.json")).toThrow(/houseStrategy/);
    expect(() => validateTemplate({ ...good, sourceKinds: ["fax"] }, "t.json")).toThrow(/sourceKinds/);
    const badExample = { ...good, exampleWrites: [{ ...good.exampleWrites[0], entityKind: "spaceship" }] };
    expect(() => validateTemplate(badExample, "t.json")).toThrow(/not one of this template's entity kinds/);
    expect(() => validateTemplate({ ...good, entityKinds: [good.entityKinds[0], good.entityKinds[0]] }, "t.json")).toThrow(/duplicate kind/);
    expect(() => loadTemplate("no-such-template")).toThrow(/unknown template/);
  });

  it("the config names the active template by id or by file; a broken one is ignored", () => {
    expect(activeTemplate({})).toBeNull();
    expect(activeTemplate({ template: "agency" })?.id).toBe("agency");
    expect(activeTemplate({ template: "missing" })).toBeNull();
    expect(activeTemplate({ templatePath: "/nonexistent/t.json" })).toBeNull();
  });
});

describe("banner guidance", () => {
  const base = { ownerName: "Rosa", houses: ["verdant-grove", "unassigned"], entities: [], binding: "claude-code", primaryHouse: "verdant-grove" };

  it("is unchanged when the config names no template", () => {
    expect(templateGuidance({})).toBeNull();
    expect(renderBanner({ ...base, guidance: null })).toBe(renderBanner(base));
    expect(renderBanner(base)).not.toContain("Worth remembering");
  });

  it("shows the template's guidance and entity kinds, under the business's name", () => {
    const guidance = templateGuidance({ template: "architecture-firm", businessName: "Verdant Grove Landscape Architecture" });
    const banner = renderBanner({ ...base, guidance });
    expect(banner).toContain("Worth remembering for Verdant Grove Landscape Architecture (architecture or landscape architecture firm):");
    expect(banner).toContain("- Plant and material selections, and every substitution with its reason.");
    expect(banner).toContain("Entity kinds: client, project, site,");
    // Guidance sits between the "what to write" paragraph and the commands.
    expect(banner.indexOf("Worth remembering")).toBeGreaterThan(banner.indexOf("Not narration"));
    expect(banner.indexOf("Worth remembering")).toBeLessThan(banner.indexOf("mycobrain-memory write"));
    expect(renderTemplateGuidance(loadTemplate("agency").template)).toContain("Worth remembering for an agency:");
  });

  it("the session-start hook shows it even when the store is unreachable", async () => {
    const env = tempEnv();
    fs.writeFileSync(path.join(env.HOME, "cred"), "x".repeat(40));
    saveConfig(env, {
      databaseUrl: "postgresql://nobody:nothing@127.0.0.1:1/none",
      bindings: { "claude-code": { audience: "mcp.claude-code", credentialRef: `file:${path.join(env.HOME, "cred")}` } },
      template: "solo-consultant", businessName: "Lark Advisory", connectTimeoutMs: 300,
    });
    const io = makeIo(env);
    expect(await run(["hook", "session-start"], io)).toBe(0);
    expect(io.text()).toContain("Worth remembering for Lark Advisory (solo consultant):");
    expect(io.text()).toContain("Memory unavailable");
  });
});

describe("custom template interview", () => {
  const answers = {
    does: "we design gardens and public landscapes for homeowners and cities",
    clients: "homeowners, developers, city parks departments",
    separate: "each client's budgets and site plans",
    costly: "plant substitutions; permit conditions; what the client approved on site",
    tools: "Gmail, Zoom, Google Drive and Notion",
  };

  it("turns five answers into a valid, editable template", () => {
    const t = templateFromAnswers("Verdant Grove Landscape Architecture", answers);
    expect(t.id).toBe("custom-verdant-grove-landscape-architecture");
    expect(t.houseStrategy).toBe("per_client");
    expect(t.entityKinds.map((k) => k.kind)).toEqual(expect.arrayContaining(["client", "homeowner", "developer", "city_parks_department"]));
    expect(t.worthRemembering).toEqual(expect.arrayContaining(["Plant substitutions.", "Permit conditions."]));
    expect(t.worthRemembering.join(" ")).toContain("Keep separate: each client's budgets and site plans");
    expect(t.sourceKinds).toEqual(expect.arrayContaining(["email", "meeting_transcript", "document", "agent_session"]));
  });

  it("a business with nothing to keep apart gets a single house", () => {
    expect(templateFromAnswers("Lark Advisory", { ...answers, separate: "nothing" }).houseStrategy).toBe("single");
  });

  it("asks the five questions and writes a file init accepts", async () => {
    const env = tempEnv();
    const out = path.join(env.HOME, "verdant.json");
    const io = makeIo(env, [answers.does, answers.clients, answers.separate, answers.costly, answers.tools]);
    expect(await run(["template", "interview", "--business", "Verdant Grove", "--out", out], io)).toBe(0);
    expect(io.text()).toContain(`wrote ${out}`);
    const t = loadTemplate(out).template;
    expect(t.label).toBe("Verdant Grove");
    expect(await run(["template", "validate", out], makeIo(env))).toBe(0);
  });

  it("runs from flags alone", async () => {
    const env = tempEnv();
    const io = makeIo(env);
    const code = await run(["template", "interview", "--yes", "--business", "Lark Advisory", "--does", "pricing advice for logistics firms",
      "--clients", "logistics companies", "--separate", "no", "--costly", "rates", "--tools", "email"], io);
    expect(code).toBe(0);
    const file = path.join(env.HOME, "config", "templates", "custom-lark-advisory.json");
    expect(fs.existsSync(file)).toBe(true);
  });

  it("template list and show", async () => {
    const io = makeIo(tempEnv());
    expect(await run(["template", "list"], io)).toBe(0);
    expect(io.text()).toContain("architecture-firm");
    const show = makeIo(tempEnv());
    expect(await run(["template", "show", "design-studio"], show)).toBe(0);
    expect(show.text()).toContain("Worth remembering:");
    expect(show.text()).toContain("mycobrain-memory write --as claude-code");
  });
});

describe("init helpers", () => {
  it("slugs, houses and role names", () => {
    expect(slugify("Verdant Grove Landscape Architecture")).toBe("verdant-grove-landscape-architecture");
    expect(slugify("Harbor & Pine Créative")).toBe("harbor-and-pine-creative");
    expect(parseHouse("maple-street-hoa=Maple Street HOA")).toEqual({ slug: "maple-street-hoa", display_name: "Maple Street HOA" });
    expect(parseHouse("client-a")).toEqual({ slug: "client-a", display_name: "Client A" });
    expect(() => parseHouse("Not A Slug")).toThrow();
    expect(roleFor("mycobrain_memory", "owner")).toBe("mycobrain_memory_owner");
    expect(roleFor("init-test.db", "service")).toBe("init_test_db_service");
  });

  it("repeatable flags", () => {
    const a = parseArgs(["--house", "a", "--house=b", "--yes"], { values: [], multi: ["house"], switches: ["yes"] });
    expect(a.lists.house).toEqual(["a", "b"]);
  });

  it("a SCRAM verifier the server can check, never the password", () => {
    const v = scramVerifier("hunter2-but-longer");
    const m = /^SCRAM-SHA-256\$4096:([^$]+)\$([^:]+):(.+)$/.exec(v);
    expect(m).not.toBeNull();
    const salted = crypto.pbkdf2Sync("hunter2-but-longer", Buffer.from(m![1], "base64"), 4096, 32, "sha256");
    const stored = crypto.createHash("sha256").update(crypto.createHmac("sha256", salted).update("Client Key").digest()).digest("base64");
    expect(m![2]).toBe(stored);
    expect(v).not.toContain("hunter2");
  });

  it("init refuses a literal connection string and needs its flags with --yes", async () => {
    const env = tempEnv();
    const io = makeIo(env);
    expect(await run(["init", "--yes", "--database-url-ref", "postgresql://u:p@h/db", "--business", "X Co", "--owner", "rosa", "--template", "agency"], io)).toBe(2);
    expect(io.errText()).toContain("env:NAME or file:/path");
    expect(io.errText()).not.toContain("u:p@");
    const io2 = makeIo(env);
    expect(await run(["init", "--yes", "--database-url-ref", "env:NOPE"], io2)).toBe(2);
    expect(io2.errText()).toContain("--business");
    expect(fs.existsSync(env.MYCOBRAIN_MEMORY_CONFIG as string)).toBe(false);
  });

  it("asks for whatever the flags leave out", async () => {
    const env = tempEnv();
    const answers = ["env:MY_DB", "", "Juniper & Oak Studio", "Mara Lee", "", "design-studio", "atlas-outdoor, kiln-coffee", "claude-code,codex"];
    const asked: string[] = [];
    const io = makeIo(env, null);
    io.prompt = async (q) => { asked.push(q); return answers.shift() ?? ""; };
    const plan = await buildPlan(io, ["--dry-run"]);
    expect(plan).not.toBeNull();
    expect(plan!.databaseUrlRef).toBe("env:MY_DB");
    expect(plan!.superuserUrlRef).toBeUndefined();
    expect(plan!.tenantSlug).toBe("juniper-and-oak-studio");
    expect(plan!.owner).toBe("mara");
    expect(plan!.ownerName).toBe("Mara Lee");
    expect(plan!.template.id).toBe("design-studio");
    expect(plan!.houses.map((h) => h.slug)).toEqual(["juniper-and-oak-studio", "atlas-outdoor", "kiln-coffee"]);
    expect(plan!.runtimes).toEqual(["claude-code", "codex"]);
    expect(asked.some((q) => q.startsWith("Your id in memory (lowercase) [mara]"))).toBe(true);
  });
});
