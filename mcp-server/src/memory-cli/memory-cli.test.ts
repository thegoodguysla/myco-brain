import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { UsageError } from "./args.js";
import { buildWriteRequest, cmdWrite, defaultHouse, drainOutbox, type WriteInput } from "./commands.js";
import {
  configPath, loadConfig, redactUrl, resolveBinding, saveConfig, type Env,
} from "./config.js";
import { mergeCatalog, ownerName, type Io } from "./context.js";
import { loadCatalog } from "./gateway.js";
import { isTransportError, redactError } from "./db.js";
import { embedQuery } from "./embed.js";
import { hookPrompt, hookSessionEnd, hookSessionStart, hookSnippet, NUDGE_EVERY } from "./hooks.js";
import { run } from "./main.js";
import { Outbox } from "./outbox.js";
import { parseHookPayload } from "./payload.js";
import { broaden, entityIn } from "./query.js";
import { renderBanner, UNAVAILABLE_NOTE } from "./render.js";

// ── helpers ───────────────────────────────────────────────────────────────
// Every test builds its own env object. Nothing reads process.env, so a
// developer shell that points at a real store can never be reached from here.

interface TestIo extends Io {
  stdout: string[];
  stderr: string[];
  exits: number[];
  text(): string;
}

function makeIo(env: Env, stdin = ""): TestIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exits: number[] = [];
  return {
    env, stdout, stderr, exits,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => stdin,
    exit: (code) => { exits.push(code); },
    fetchImpl: async () => { throw new Error("no embedder in unit tests"); },
    text: () => stdout.join("\n"),
  };
}

function tempEnv(extra: Env = {}): Env & { HOME: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-memory-test-"));
  return {
    HOME: home,
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, "config", "memory.json"),
    MYCOBRAIN_STATE_DIR: path.join(home, "state"),
    ...extra,
  };
}

/** Nothing listens on port 1: connection refused at once. */
const DEAD_DB_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";

function configured(extra: Env = {}): Env & { HOME: string } {
  const env = tempEnv({ TEST_CRED: "test-credential-value", ...extra });
  saveConfig(env, {
    databaseUrl: DEAD_DB_URL,
    binding: "claude-code",
    bindings: {
      "claude-code": { audience: "mcp.claude", credentialRef: "env:TEST_CRED" },
      codex: { audience: "mcp.codex", credentialRef: "env:TEST_CRED" },
    },
    ownerName: "Jordan",
  });
  return env;
}

const LONG_PROMPT = "What did we decide about the planting schedule for the riverside courtyard project?";

// ── config ────────────────────────────────────────────────────────────────

describe("config precedence", () => {
  it("uses MYCOBRAIN_MEMORY_CONFIG, then XDG_CONFIG_HOME, then ~/.config", () => {
    expect(configPath({ HOME: "/h", MYCOBRAIN_MEMORY_CONFIG: "~/x.json" })).toBe("/h/x.json");
    expect(configPath({ HOME: "/h", XDG_CONFIG_HOME: "/xdg" })).toBe("/xdg/mycobrain/memory.json");
    expect(configPath({ HOME: "/h" })).toBe("/h/.config/mycobrain/memory.json");
  });

  it("env beats the per-binding entry, which beats the top-level default", () => {
    const env = tempEnv({ REF_A: "cred-a", REF_TOP: "cred-top" });
    saveConfig(env, {
      databaseUrl: "postgresql://cfg@host/db",
      audience: "top-audience",
      credentialRef: "env:REF_TOP",
      bindings: { codex: { audience: "codex-audience", credentialRef: "env:REF_A" } },
    });
    const cfg = loadConfig(env);

    const top = resolveBinding(env, cfg, "claude-code");
    expect(top).toMatchObject({ audience: "top-audience", credential: "cred-top", databaseUrl: "postgresql://cfg@host/db" });

    const codex = resolveBinding(env, cfg, "codex");
    expect(codex).toMatchObject({ audience: "codex-audience", credential: "cred-a" });
    expect(codex.sources.audience).toBe("config bindings.codex");

    const overridden = resolveBinding({
      ...env, MEMORY_DATABASE_URL: "postgresql://env@host/db", MEMORY_GATEWAY_CREDENTIAL: "env-cred",
      MEMORY_GATEWAY_AUDIENCE: "env-audience",
    }, cfg, "codex");
    expect(overridden).toMatchObject({ databaseUrl: "postgresql://env@host/db", credential: "env-cred", audience: "env-audience" });
    expect(overridden.sources).toEqual({
      databaseUrl: "env MEMORY_DATABASE_URL", audience: "env MEMORY_GATEWAY_AUDIENCE", credential: "env MEMORY_GATEWAY_CREDENTIAL",
    });
  });

  it("binding name: --as, then MYCOBRAIN_MEMORY_AS, then config, then claude-code", () => {
    expect(resolveBinding({}, {}, undefined).binding).toBe("claude-code");
    expect(resolveBinding({}, { binding: "cfg" }, undefined).binding).toBe("cfg");
    expect(resolveBinding({ MYCOBRAIN_MEMORY_AS: "envb" }, { binding: "cfg" }, undefined).binding).toBe("envb");
    expect(resolveBinding({ MYCOBRAIN_MEMORY_AS: "envb" }, { binding: "cfg" }, "flag").binding).toBe("flag");
  });

  it("reads a credential from a file: reference", () => {
    const env = tempEnv();
    const file = path.join(env.HOME, "cred");
    fs.writeFileSync(file, "file-cred\n", { mode: 0o600 });
    const b = resolveBinding(env, { credentialRef: `file:${file}`, audience: "a" }, undefined);
    expect(b.credential).toBe("file-cred");
  });

  it("writes the config 0600 inside a 0700 directory, even over a looser file", () => {
    const env = tempEnv();
    const file = configPath(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{}", { mode: 0o644 });
    saveConfig(env, { databaseUrl: "postgresql://u:secret@h/d" });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(loadConfig(env).databaseUrl).toBe("postgresql://u:secret@h/d");
  });

  it("never stores or prints a credential", async () => {
    const env = tempEnv();
    const io = makeIo(env);
    expect(await run(["config", "set", "credential", "abc"], io)).toBe(2);
    expect(await run(["config", "set", "credentialRef", "plain-secret"], io)).toBe(2);
    expect(fs.existsSync(configPath(env))).toBe(false);

    expect(await run(["config", "set", "databaseUrl", "postgresql://u:hunter2@h/d"], io)).toBe(0);
    expect(await run(["config", "set", "bindings.codex.credentialRef", "env:SOME_VAR"], io)).toBe(0);
    io.stdout.length = 0;
    await run(["config", "show"], io);
    expect(io.text()).not.toContain("hunter2");
    expect(io.text()).toContain("env:SOME_VAR");
  });

  it("redacts passwords in URLs and errors", () => {
    expect(redactUrl("postgresql://u:pw@h:5432/d")).toBe("postgresql://u:***@h:5432/d");
    expect(redactError(new Error("failed for postgresql://u:pw@h/d password=pw"))).not.toContain("pw@");
  });
});

// ── hook payloads ─────────────────────────────────────────────────────────

describe("hook payload parsing", () => {
  it("reads Claude Code payloads", () => {
    const p = parseHookPayload(JSON.stringify({
      session_id: "abc", transcript_path: "/t.jsonl", cwd: "/w", hook_event_name: "UserPromptSubmit", prompt: "hello there",
    }));
    expect(p).toMatchObject({ session: "abc", transcriptPath: "/t.jsonl", cwd: "/w", event: "UserPromptSubmit", prompt: "hello there" });
  });

  it("reads Codex payloads, including thread ids and notify-style messages", () => {
    expect(parseHookPayload(JSON.stringify({ thread_id: "t1", prompt: "p", transcript_path: "/r.jsonl" })))
      .toMatchObject({ session: "t1", prompt: "p", transcriptPath: "/r.jsonl" });
    expect(parseHookPayload(JSON.stringify({ "thread-id": "t2", "input-messages": ["first", "latest message"] })))
      .toMatchObject({ session: "t2", prompt: "latest message" });
  });

  it("turns anything unreadable into an empty payload", () => {
    for (const raw of ["", "not json", "[1,2]", "null", "{\"session_id\": 5}"]) {
      expect(parseHookPayload(raw).session).toBeNull();
    }
  });
});

// ── hooks ─────────────────────────────────────────────────────────────────

describe("hooks", () => {
  it("skips short prompts without touching the database", async () => {
    const env = configured();
    const io = makeIo(env, JSON.stringify({ session_id: "s", prompt: "yes, go on" }));
    expect(await hookPrompt(io, "claude-code")).toBe(0);
    expect(io.stdout).toEqual([]);
    expect(io.stderr).toEqual([]);
  });

  it("fails open on a dead database: exit 0 and a short note", async () => {
    const env = configured();
    const start = makeIo(env, "{}");
    expect(await hookSessionStart(start, "claude-code")).toBe(0);
    expect(start.text()).toContain(UNAVAILABLE_NOTE);
    // It still says where memory lives, so the agent can write later.
    expect(start.text()).toContain("mycobrain-memory write --as claude-code");

    const prompt = makeIo(env, JSON.stringify({ session_id: "s", prompt: LONG_PROMPT }));
    expect(await hookPrompt(prompt, "claude-code")).toBe(0);
    expect(prompt.text()).toContain(UNAVAILABLE_NOTE);
    expect(prompt.exits).toEqual([]);
  });

  it("fails open when not configured at all", async () => {
    const io = makeIo(tempEnv(), "{}");
    expect(await hookSessionStart(io, undefined)).toBe(0);
    expect(io.text()).toMatch(/not configured/);
    const p = makeIo(tempEnv(), JSON.stringify({ prompt: LONG_PROMPT }));
    expect(await hookPrompt(p, undefined)).toBe(0);
    expect(p.stdout).toEqual([]);
  });

  it("fails open through the CLI entry point too, whatever the arguments", async () => {
    const env = configured();
    expect(await run(["hook", "session-start", "--as"], makeIo(env, "{}"))).toBe(0);
    expect(await run(["hook", "nonsense"], makeIo(env, "{}"))).toBe(0);
  });

  it("does nothing inside the harvester's own child sessions", async () => {
    const env = configured({ MYCOBRAIN_MEMORY_HARVEST_CHILD: "1" });
    const transcript = path.join(env.HOME, "t.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    const io = makeIo(env, JSON.stringify({ session_id: "s", prompt: LONG_PROMPT, transcript_path: transcript }));
    expect(await hookSessionStart(io, undefined)).toBe(0);
    expect(await hookPrompt(io, undefined)).toBe(0);
    expect(await hookSessionEnd(io, undefined)).toBe(0);
    expect(io.stdout).toEqual([]);
    expect(fs.existsSync(path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl"))).toBe(false);
  });

  it("session-end only enqueues the transcript path, for both runtimes", async () => {
    const env = configured();
    const transcript = path.join(env.HOME, "t.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    await hookSessionEnd(makeIo(env, JSON.stringify({ session_id: "c1", transcript_path: transcript, cwd: "/w", reason: "exit" })), "claude-code");
    await hookSessionEnd(makeIo(env, JSON.stringify({ thread_id: "x1", transcript_path: transcript })), "codex");
    // A missing transcript is not queued.
    await hookSessionEnd(makeIo(env, JSON.stringify({ session_id: "c2", transcript_path: "/nope.jsonl" })), "claude-code");
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    const rows = fs.readFileSync(queue, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows).toHaveLength(2);
    expect(Object.keys(rows[0]).sort()).toEqual(["cwd", "queued_at", "reason", "runtime", "session", "transcript"]);
    expect(rows[0]).toMatchObject({ transcript, session: "c1", runtime: "claude-code", cwd: "/w", reason: "exit" });
    expect(rows[1]).toMatchObject({ session: "x1", runtime: "codex" });
    expect(fs.statSync(queue).mode & 0o777).toBe(0o600);
  });

  it("honors MYCOBRAIN_MEMORY_QUEUE", async () => {
    const env = configured();
    const transcript = path.join(env.HOME, "t.jsonl");
    fs.writeFileSync(transcript, "{}\n");
    env.MYCOBRAIN_MEMORY_QUEUE = path.join(env.HOME, "elsewhere", "q.jsonl");
    await hookSessionEnd(makeIo(env, JSON.stringify({ session_id: "c1", transcript_path: transcript })), undefined);
    expect(fs.readFileSync(env.MYCOBRAIN_MEMORY_QUEUE, "utf8")).toContain("\"session\":\"c1\"");
  });

  it("nudges a write on every tenth prompt of a session, not the others", async () => {
    // Configured against a dead store: recall fails open, the nudge still counts.
    const env = configured();
    const nudges: number[] = [];
    for (let i = 1; i <= 2 * NUDGE_EVERY; i++) {
      const io = makeIo(env, JSON.stringify({ session_id: "same", prompt: LONG_PROMPT }));
      await hookPrompt(io, undefined);
      if (io.text().includes("Reminder:")) nudges.push(i);
    }
    expect(nudges).toEqual([NUDGE_EVERY, 2 * NUDGE_EVERY]);
  });

  it("prints valid hook config for both runtimes", async () => {
    for (const runtime of ["claude-code", "codex"] as const) {
      const io = makeIo(tempEnv());
      expect(await run(["hooks", "print", "--runtime", runtime], io)).toBe(0);
      const parsed = JSON.parse(io.text());
      expect(parsed).toEqual(hookSnippet(runtime));
      const commands = JSON.stringify(parsed);
      for (const event of ["session-start", "prompt", "session-end"]) {
        expect(commands).toContain(`mycobrain-memory hook ${event} --as ${runtime}`);
      }
    }
    expect(await run(["hooks", "print", "--runtime", "vim"], makeIo(tempEnv()))).toBe(2);
  });
});

// ── banner ────────────────────────────────────────────────────────────────

describe("session-start banner", () => {
  it("names this business's owner, houses and entities, and nothing else", () => {
    const text = renderBanner({
      ownerName: "Rosa", houses: ["unassigned", "verdant-grove", "hillside-hoa"],
      entities: ["Hillside HOA", "City Parks Dept"], binding: "codex", primaryHouse: "verdant-grove",
    });
    expect(text).toContain("Rosa's business");
    expect(text).toContain("Houses: hillside-hoa, verdant-grove, unassigned.");
    expect(text).toContain("Known entities: Hillside HOA, City Parks Dept.");
    expect(text).toContain("--house hillside-hoa --entity \"Hillside HOA\"");
    expect(text).toContain("a preference stated by the owner");
    expect(text).toContain("--as codex");
  });

  it("says plainly when no entities are known", () => {
    const text = renderBanner({ ownerName: null, houses: ["unassigned"], entities: [], binding: "claude-code" });
    expect(text).toContain("the owner's business");
    expect(text).toContain("No entities are known yet");
  });
});

// ── write validation ──────────────────────────────────────────────────────

const BASE: WriteInput = {
  text: "Planting moves to the second week of April.", binding: "claude-code", factType: "assertion",
  assertionType: "decision", domain: "delivery", sourceKind: "manual", supersedeReason: "superseded",
  volatility: "slow", sensitivity: "internal",
};

describe("write validation", () => {
  const now = new Date("2026-10-14T12:00:00Z");

  it("refuses empty text, an entity without a house, and mismatched lesson types", () => {
    expect(() => buildWriteRequest({ ...BASE, text: "  " }, now)).toThrow(UsageError);
    expect(() => buildWriteRequest({ ...BASE, entity: "Hillside HOA" }, now)).toThrow(/requires --house/);
    expect(() => buildWriteRequest({ ...BASE, factType: "lesson", assertionType: "decision" }, now)).toThrow(/lesson/);
    expect(() => buildWriteRequest({ ...BASE, eventDate: "April 2" }, now)).toThrow(/YYYY-MM-DD/);
    expect(() => buildWriteRequest({ ...BASE, supersedes: "not-a-uuid" }, now)).toThrow(/uuid/);
  });

  it("never guesses a house: lessons go to the owner's house, everything else to unassigned", () => {
    expect(defaultHouse("lesson", "verdant-grove")).toBe("verdant-grove");
    expect(defaultHouse("lesson", undefined)).toBeNull();
    expect(defaultHouse("assertion", "verdant-grove")).toBe("unassigned");
    expect(buildWriteRequest(BASE, now).house).toBe("unassigned");
  });

  it("dates a fact by when it happened, and keys it on its content", () => {
    const r = buildWriteRequest({ ...BASE, eventDate: "2026-04-02", ref: "site/plan" }, now);
    expect(r).toMatchObject({ event_date: "2026-04-02", effective_from: "2026-04-02T00:00:00.000Z", canonical_ref: "site/plan" });
    expect(r.source_ref).toMatch(/^site\/plan#[0-9a-f]{16}$/);
    expect(r.idem).toBe(buildWriteRequest({ ...BASE, ref: "other" }, now).idem);
    expect(r.relation).toBe("internal");
    expect(buildWriteRequest({ ...BASE, house: "x", entity: "Y" }, now).relation).toBeNull();
  });

  it("refuses bad enum values and unwritable fact types before any connection", async () => {
    const env = configured();
    const cases: string[][] = [
      ["write", "--text", "x", "--domain", "gardening"],
      ["write", "--text", "x", "--fact-type", "dossier"],
      ["write", "--text", "x", "--sensitivity", "secret"],
      ["write", "--text", "x", "--fact-type", "assertion", "--assertion-type", "decision", "--entity", "Y"],
    ];
    for (const argv of cases) {
      const io = makeIo(env);
      expect(await run(argv, io)).toBe(2);
      expect(io.stderr.join("")).toMatch(/mycobrain-memory:/);
    }
  });
});

// ── outbox ────────────────────────────────────────────────────────────────

describe("outbox", () => {
  it("queues a write locally when the database is unreachable, then refuses to lose or duplicate it", async () => {
    const env = configured({ MYCOBRAIN_MEMORY_NO_RETRY: "1" });
    const argv = ["write", "--ref", "site/schedule", "--text", "Planting moves to the second week of April."];
    const io = makeIo(env);
    expect(await cmdWrite(io, argv.slice(1))).toBe(75);
    expect(JSON.parse(io.stdout[0])).toMatchObject({ outcome: "queued_locally", ref: "site/schedule" });

    // The same write again is recognized, not duplicated.
    const again = makeIo(env);
    expect(await cmdWrite(again, argv.slice(1))).toBe(75);
    const box = new Outbox(env.MYCOBRAIN_STATE_DIR as string);
    expect(box.all()).toHaveLength(1);

    // The stored request never carries the credential.
    const raw = fs.readFileSync(path.join(box.dir, "ops", `${box.all()[0].opKey}.json`), "utf8");
    expect(raw).not.toContain("test-credential-value");

    // A different classification of the same fact is a conflict.
    const conflict = makeIo(env);
    expect(await cmdWrite(conflict, [...argv.slice(1), "--sensitivity", "internal"])).toBe(1);
    expect(JSON.parse(conflict.stdout[0]).outcome).toBe("conflict");

    // A drain against a still-dead store leaves it pending.
    const drain = makeIo(env);
    expect(await drainOutbox(drain, loadConfig(env), box, 10, 5)).toBe(75);
    expect(box.status()).toMatchObject({ pending: 1, committed: 0 });
  });

  it("keeps per-ref order and lets unrelated refs through", () => {
    const env = tempEnv();
    const box = new Outbox(env.MYCOBRAIN_STATE_DIR as string);
    const now = new Date();
    const first = box.enqueue("b", buildWriteRequest({ ...BASE, ref: "r1", text: "one" }, now), false, "w1").op;
    box.markRetry(first.opKey, "w1", "down", "transport");
    const second = box.enqueue("b", buildWriteRequest({ ...BASE, ref: "r1", text: "two" }, now), false, "w2").op;
    expect(box.hasEarlier(second)).toBe(true);
    box.release(second.opKey, "w2");
    const other = box.enqueue("b", buildWriteRequest({ ...BASE, ref: "r2", text: "three" }, now), false, "w3").op;
    box.release(other.opKey, "w3");

    const claimed1 = box.claimNext("drainer");
    expect(claimed1?.opKey).toBe(first.opKey);
    box.markNeedsReview(first.opKey, "drainer", "rejected by store");
    // r1 is now blocked behind a held write; r2 still flows.
    const claimed2 = box.claimNext("drainer");
    expect(claimed2?.opKey).toBe(other.opKey);
    box.markCommitted(other.opKey, "drainer", { assertion_id: "a", receipt_id: null, created: true });
    expect(box.claimNext("drainer")).toBeNull();

    // A result from someone who no longer holds the lease is not applied.
    expect(box.markCommitted(second.opKey, "stranger", { assertion_id: "x", receipt_id: null, created: true })).toBe(false);

    expect(box.dismiss(first.seq, "reviewed: duplicate of an older fact")).toBe(true);
    expect(box.claimNext("drainer")?.opKey).toBe(second.opKey);
  });
});

// ── query shaping, embedder, transport errors ─────────────────────────────

describe("query helpers", () => {
  it("broadens a sentence into an OR of its distinctive terms", () => {
    expect(broaden("why did the irrigation timer stop working on the north lawn"))
      .toBe("irrigation or timer or stop or working or north or lawn");
    expect(broaden("is it on?")).toBeNull();
  });

  it("finds the first named entity, whole words only", () => {
    const names = ["Hillside HOA", "City Parks", "Parks"];
    expect(entityIn("notes for City Parks and Hillside HOA", names)).toBe("City Parks");
    expect(entityIn("sparks fly", names)).toBeNull();
  });

  it("returns null when no embedder answers, and a vector when one does", async () => {
    expect(await embedQuery("q", { timeoutMs: 50, fetchImpl: async () => { throw new Error("down"); } })).toBeNull();
    const vec = Array.from({ length: 768 }, () => 0.5);
    const ok = await embedQuery("q", {
      timeoutMs: 50, fetchImpl: async () => new Response(JSON.stringify({ embeddings: [vec] }), { status: 200 }),
    });
    expect(ok?.startsWith("[0.500000,")).toBe(true);
  });

  it("classifies transport failures apart from the store's verdicts", () => {
    expect(isTransportError(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }))).toBe(true);
    expect(isTransportError(Object.assign(new Error("gone"), { code: "08006" }))).toBe(true);
    expect(isTransportError(Object.assign(new Error("timeout"), { code: "57014" }))).toBe(true);
    expect(isTransportError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isTransportError(Object.assign(new Error("Unknown house x"), { code: "22023" }))).toBe(false);
    expect(isTransportError(Object.assign(new Error("denied"), { code: "42501" }))).toBe(false);
  });
});

// ── catalog: the store's catalog read, with the older inference as fallback ─

describe("loadCatalog", () => {
  const creds = { credential: "c", audience: "a" };
  // A fake connection: answers the catalog read from `catalog` (or fails with
  // `catalogError`), and the inference queries from `rows`.
  function fakeDb(opts: { catalog?: unknown; catalogError?: { code: string; message: string }; rows?: object[] }) {
    const calls: string[] = [];
    return {
      calls,
      query: (async (sql: string) => {
        calls.push(sql);
        if (sql.includes("read_authenticated_catalog")) {
          if (opts.catalogError) throw Object.assign(new Error(opts.catalogError.message), { code: opts.catalogError.code });
          return { rows: [{ catalog: opts.catalog }] };
        }
        if (sql.includes("owner_principal")) return { rows: [{ owner: "alex" }] };
        return { rows: opts.rows ?? [] };
      }) as never,
    };
  }

  it("uses the store's catalog read: names without facts, and the owner's display name", async () => {
    const db = fakeDb({ catalog: {
      owner: { principal_id: "alex", display_name: "Alex" },
      houses: [{ slug: "client-a", display_name: "Client A" }],
      entities: [{ canonical_name: "Northwind Labs", entity_kind: "client", house_slugs: ["client-a"] }],
    } });
    const cat = await loadCatalog(db, creds);
    // Exactly what the store lists: a binding scoped to client-a is not shown `unassigned`.
    expect(cat).toEqual({
      owner: "alex", ownerDisplayName: "Alex", houses: ["client-a"],
      entities: ["Northwind Labs"], source: "database", exact: true,
    });
    expect(mergeCatalog(cat, { primaryHouse: "acme-studio", houses: ["extra"] }).houses).toEqual(["client-a"]);
    expect(db.calls).toHaveLength(1);
    expect(ownerName({}, cat)).toBe("Alex");
    expect(ownerName({ ownerName: "Alexandra" }, cat)).toBe("Alexandra");
  });

  it("falls back to inferring names from readable facts when the store has no catalog read", async () => {
    const db = fakeDb({
      catalogError: { code: "42883", message: "function memory.read_authenticated_catalog(unknown, unknown) does not exist" },
      rows: [{ assertion_id: "1", house_slug: "client-a", entity_name: "Northwind Labs", recorded_at: new Date() }],
    });
    const cat = await loadCatalog(db, creds);
    expect(cat).toEqual({ owner: "alex", houses: ["client-a", "unassigned"], entities: ["Northwind Labs"], source: "database" });
    expect(ownerName({}, cat)).toBe("alex");
  });

  it("does not hide any other failure behind the fallback", async () => {
    const db = fakeDb({ catalogError: { code: "28000", message: "Invalid credential" } });
    await expect(loadCatalog(db, creds)).rejects.toThrow("Invalid credential");
  });
});
