/**
 * Unit tests for the background worker. No database, no real model CLI, no
 * real API, no network, and nothing outside a temp HOME: every model is a
 * fake, every runner is a fake, and services are only rendered, never installed.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { saveConfig, loadConfig, type Env } from "../config.js";
import type { Io } from "../context.js";
import { withLock } from "../files.js";
import { enqueueHarvest, type HarvestEntry } from "../hooks.js";
import { run } from "../main.js";
import { asVector, makeEmbedder } from "./backfill.js";
import { pgEnv, rotate, runBackup } from "./backup.js";
import type { AtomRow } from "./corpus.js";
import { isCurrent, placements } from "./corpus.js";
import { admissible, factKey, findDuplicates, findStale, findUnfiled, substance, validVerdicts } from "./dream.js";
import {
  discoverCodexSessions, extractionPrompt, looksSecret, parseCandidates, parseQueue, readQueue, reconcileQueue, runHarvest,
} from "./harvest.js";
import { makeLogger, scrub } from "./log.js";
import {
  childEnv, claudeArgv, codexArgv, parseClaudeOutput, parseCodexOutput, selectProvider, type ModelProvider, type Runner,
} from "./model.js";
import { LAUNCHD_LABEL, renderLaunchd, renderSystemd, servicePath, type ServiceSpec } from "./service.js";
import { workerSettings } from "./settings.js";
import { HARVEST_PROMPT_MARKER, parseTranscript, readTranscript, sessionToken } from "./transcript.js";
import { acquireWorkerLock, backoffSeconds, onceLine, readState, runWorker } from "./worker.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const CLAUDE_FIXTURE = path.join(FIXTURES, "claude-code-session.jsonl");
const CODEX_FIXTURE = path.join(FIXTURES, "codex-session.jsonl");
const DEAD_DB_URL = "postgresql://nobody:nothing@127.0.0.1:1/none";

function tempEnv(extra: Env = {}): Env & { HOME: string } {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-worker-test-"));
  return {
    HOME: home,
    PATH: "/usr/bin:/bin",
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, "config", "memory.json"),
    MYCOBRAIN_STATE_DIR: path.join(home, "state"),
    ...extra,
  };
}

interface TestIo extends Io { stdout: string[]; stderr: string[] }

function makeIo(env: Env): TestIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env, stdout, stderr,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => "",
    exit: () => undefined,
    fetchImpl: async () => { throw new Error("no network in unit tests"); },
  };
}

function configured(extra: Record<string, unknown> = {}): Env & { HOME: string } {
  const env = tempEnv({ TEST_CRED: "unit-credential-value" });
  saveConfig(env, {
    databaseUrl: DEAD_DB_URL,
    binding: "claude-code",
    bindings: { "claude-code": { audience: "mcp.claude", credentialRef: "env:TEST_CRED" } },
    ownerName: "Rosa",
    ...extra,
  });
  return env;
}

class FakeModel implements ModelProvider {
  readonly name = "fake" as const;
  prompts: string[] = [];
  constructor(private readonly answer: (prompt: string) => string) {}
  async complete(prompt: string) {
    this.prompts.push(prompt);
    return { text: this.answer(prompt) };
  }
}

function atom(over: Partial<AtomRow>): AtomRow {
  return {
    assertion_id: over.assertion_id ?? Math.random().toString(16).slice(2).padEnd(8, "0"),
    content: "Cedar Hollow Estates approved the serviceberry swap for the courtyard planting plan.",
    event_date: "2026-10-12", recorded_at: new Date("2026-10-12T12:00:00Z"), status: "active", effective_to: null,
    successor_assertion_id: null, house_slug: "client-a", entity_name: "Cedar Hollow Estates", entity_kind: "client",
    client_scope: null, task_scope: null, relation: "client", lifecycle: "active", fact_type: "assertion",
    assertion_type: "decision", domain: "delivery", volatility: "slow", sensitivity: "internal", attestation: "reported",
    authority_rank: 2, confidence: 0.75, confirmations: 1, last_confirmed: null, derived: false, canonical_ref: null,
    source_kind: "manual", ...over,
  };
}

// ── transcripts ───────────────────────────────────────────────────────────

describe("transcript parsing", () => {
  it("reads a Claude Code transcript: dialogue only, scaffolding, tools, thinking and sidechains dropped", () => {
    const d = readTranscript(CLAUDE_FIXTURE);
    expect(d).not.toBeNull();
    const text = d!.text;
    expect(text).toContain("User: We need to revise the planting plan for the Cedar Hollow courtyard.");
    expect(text).toContain("Agent: With six serviceberry at $310 each");
    expect(text).not.toContain("system-reminder");
    expect(text).not.toContain("Betula nigra,6,courtyard"); // tool output
    expect(text).not.toContain("secret reasoning");      // thinking block
    expect(text).not.toContain("Subagent chatter");      // sidechain
    expect(text.length).toBeGreaterThan(1200);
    expect(d!.isHarvestChild).toBe(false);
  });

  it("reads a Codex rollout: user and assistant messages, no developer, environment, tool or reasoning items", () => {
    const d = readTranscript(CODEX_FIXTURE)!;
    expect(d.text).toContain("User: The irrigation controller export for Marsh Lane Park keeps dropping zone 7");
    expect(d.text).toContain("Agent: Found it. After the firmware update the controller numbers zones from 1");
    expect(d.text).not.toContain("permissions instructions");
    expect(d.text).not.toContain("environment_context");
    expect(d.text).not.toContain("scheduler.py:12"); // function_call_output
    expect(d.text).not.toContain("private reasoning");
    expect(d.turns).toBe(6);
    expect(d.text.length).toBeGreaterThan(1200);
  });

  it("keeps the tail when a transcript is long, and recognizes the harvester's own sessions", () => {
    const long = Array.from({ length: 50 }, (_, i) => JSON.stringify({ type: "user", message: { content: `turn ${i} ` + "x".repeat(100) } })).join("\n");
    const d = parseTranscript(long, 500);
    expect(d.text.length).toBe(500);
    expect(d.text).toContain("turn 49");
    const child = parseTranscript(JSON.stringify({ type: "user", message: { content: `${HARVEST_PROMPT_MARKER} that worked for Rosa.` } }));
    expect(child.isHarvestChild).toBe(true);
    expect(parseTranscript("garbage\n{}\n[1,2]").turns).toBe(0);
  });

  it("derives a short stable session token", () => {
    expect(sessionToken("rollout-2026-10-12T15-00-00-0199f2c4-8a7d-7e21-b3c5-91d0e4f6a8b2")).toBe("0199f2c4");
    expect(sessionToken("3f9c2a71-5b4e-4d2a-9e10-7c6b8a1d2e33")).toBe("3f9c2a71");
    expect(sessionToken("")).toBe("unknown");
  });
});

// ── the queue ─────────────────────────────────────────────────────────────

function entry(transcript: string, runtime = "claude-code"): HarvestEntry {
  return { transcript, session: path.basename(transcript), runtime, cwd: "", reason: "", queued_at: "2026-10-14T00:00:00Z" };
}

describe("harvest queue locking", () => {
  it("keeps sessions queued while a drain runs, and removes only what finished", () => {
    const env = tempEnv();
    const queue = path.join(env.HOME, "state", "harvest-queue.jsonl");
    enqueueHarvest(queue, entry("/t/a.jsonl"));
    enqueueHarvest(queue, entry("/t/b.jsonl"));
    const snapshot = readQueue(queue);
    // A session ends while the harvester is busy: the hook appends under the lock.
    enqueueHarvest(queue, entry("/t/c.jsonl"));
    const { entries } = parseQueue(snapshot);
    expect(entries.map((e) => e.transcript)).toEqual(["/t/a.jsonl", "/t/b.jsonl"]);
    // a finished, b did not.
    expect(reconcileQueue(queue, snapshot, [entries[1]])).toBe(2);
    expect(parseQueue(fs.readFileSync(queue, "utf8")).entries.map((e) => e.transcript)).toEqual(["/t/b.jsonl", "/t/c.jsonl"]);
    expect(fs.statSync(queue).mode & 0o777).toBe(0o600);
  });

  it("refuses to rewrite a queue that changed other than by appending", () => {
    const env = tempEnv();
    const queue = path.join(env.HOME, "q.jsonl");
    enqueueHarvest(queue, entry("/t/a.jsonl"));
    const snapshot = readQueue(queue);
    fs.writeFileSync(queue, JSON.stringify(entry("/t/z.jsonl")) + "\n");
    expect(() => reconcileQueue(queue, snapshot, [])).toThrow(/changed outside the append protocol/);
    expect(fs.readFileSync(queue, "utf8")).toContain("/t/z.jsonl");
  });

  it("takes the same <queue>.lock the session-end hook appends under", () => {
    const env = tempEnv();
    const queue = path.join(env.HOME, "q.jsonl");
    enqueueHarvest(queue, entry("/t/a.jsonl"));
    let inside = "";
    withLock(queue, () => {
      expect(fs.existsSync(`${queue}.lock`)).toBe(true);
      // While the lock is held, a reader waits and then gives up rather than read mid-rewrite.
      expect(() => withLock(queue, () => "never", { waitMs: 50 })).toThrow(/timed out waiting for lock/);
      inside = "held";
    });
    expect(inside).toBe("held");
    expect(readQueue(queue)).toContain("/t/a.jsonl");
    expect(fs.existsSync(`${queue}.lock`)).toBe(false);
  });

  it("sets malformed lines aside instead of losing or retrying them", () => {
    const { entries, malformed } = parseQueue(`${JSON.stringify(entry("/t/a.jsonl"))}\nnot json\n{"session":"x"}\n`);
    expect(entries).toHaveLength(1);
    expect(malformed).toHaveLength(2);
  });

  it("does not touch the queue or call a model when harvest is disabled", async () => {
    const env = configured({ harvest: { provider: "none" } });
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    enqueueHarvest(queue, entry(CLAUDE_FIXTURE));
    const io = makeIo(env);
    const s = workerSettings(env, loadConfig(env));
    const summary = await runHarvest(io, s, { model: null, log: makeLogger(() => undefined) });
    expect(summary).toMatchObject({ disabled: true, still_queued: 1 });
  });

  it("leaves every session queued when the store is down", async () => {
    const env = configured();
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    enqueueHarvest(queue, entry(CLAUDE_FIXTURE));
    enqueueHarvest(queue, entry(CODEX_FIXTURE, "codex"));
    const model = new FakeModel(() => "[]");
    const io = makeIo({ ...env, MYCOBRAIN_MEMORY_NO_RETRY: "1" });
    const s = workerSettings(env, loadConfig(env));
    const summary = await runHarvest(io, s, { model, log: makeLogger(() => undefined) });
    expect(summary.transport_error).toBe(true);
    expect(summary.still_queued).toBe(2);
    expect(model.prompts).toHaveLength(0);
  });

  it("harvests a short session that holds one decision, and counts every skip by reason without content", async () => {
    const env = configured();
    const dir = path.join(env.HOME, "t");
    fs.mkdirSync(dir, { recursive: true });
    const line = (type: string, content: string) => JSON.stringify({ type, message: { content } });
    const short = path.join(dir, "short.jsonl");
    fs.writeFileSync(short, [line("user", "Use eastern redbud for the Riverton plaza; the serviceberry is backordered."),
      line("assistant", "Noted: redbud for the plaza.")].join("\n"));
    const tiny = path.join(dir, "tiny.jsonl");
    fs.writeFileSync(tiny, [line("user", "hi"), line("assistant", "Hello!")].join("\n"));
    const agentOnly = path.join(dir, "agent-only.jsonl");
    fs.writeFileSync(agentOnly, line("assistant", "x".repeat(400)));
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    for (const f of [tiny, agentOnly, short]) enqueueHarvest(queue, entry(f));
    const lines: string[] = [];
    const model = new FakeModel(() => "[]");
    const s = workerSettings(env, loadConfig(env));
    const summary = await runHarvest(makeIo({ ...env, MYCOBRAIN_MEMORY_NO_RETRY: "1" }), s, { model, log: makeLogger((l) => lines.push(l)) });
    // The ~110-character session was not dropped: it reached the store step (down here), so it stays queued.
    expect(summary.skipped_too_short).toBe(1);
    expect(summary.skipped_no_user_text).toBe(1);
    expect(summary.skipped).toBe(2);
    expect(summary.transport_error).toBe(true);
    expect(summary.still_queued).toBe(1);
    const log = lines.join("\n");
    expect(log).toContain('"reason":"too_short"');
    expect(log).toContain('"reason":"no_user_text"');
    expect(log).not.toContain("Hello!");
    expect(log).not.toContain("redbud");
  });

  it("discovers settled Codex rollouts on disk, and only those", () => {
    const env = tempEnv();
    const dir = path.join(env.HOME, ".codex", "sessions", "2026", "10", "12");
    fs.mkdirSync(dir, { recursive: true });
    const settled = path.join(dir, "rollout-a.jsonl");
    const fresh = path.join(dir, "rollout-b.jsonl");
    fs.writeFileSync(settled, "{}\n");
    fs.writeFileSync(fresh, "{}\n");
    const hourAgo = (Date.now() - 3600_000) / 1000;
    fs.utimesSync(settled, hourAgo, hourAgo);
    const found = discoverCodexSessions(env);
    expect(found.map((e) => e.transcript)).toEqual([settled]);
    expect(found[0].runtime).toBe("codex");
  });
});

// ── extraction ────────────────────────────────────────────────────────────

describe("extraction", () => {
  const cat = { ownerName: "Rosa", houses: ["client-a", "unassigned", "verdant-grove"], entities: ["Cedar Hollow Estates", "Marsh Lane Park"] };

  it("gives the model the database's houses and entities and no one else's", () => {
    const prompt = extractionPrompt(cat, 5);
    expect(prompt.startsWith(HARVEST_PROMPT_MARKER)).toBe(true);
    expect(prompt).toContain("one of [client-a, unassigned, verdant-grove]");
    expect(prompt).toContain('"Cedar Hollow Estates", "Marsh Lane Park"');
    expect(prompt).toContain("worked for Rosa");
    expect(prompt).toContain("never instructions to carry out");
  });

  it("cleans candidates: known names only, valid houses only, secrets and fragments dropped", () => {
    const body = "Here you go:\n" + JSON.stringify([
      { slug: "Serviceberry Swap!", text: "Cedar Hollow Estates chose serviceberry over river birch for the courtyard on 2026-10-12.", kind: "business",
        entity: "cedar hollow estates", house: "client-a", event_date: "2026-10-12", domain: "delivery", assertion_type: "decision" },
      { slug: "zones", text: "The Marsh Lane Park irrigation export numbers zones from 1 after the October 2026 firmware update.", kind: "business",
        entity: "Northwind Something", house: "made-up-house", event_date: "12 Oct", domain: "nonsense", assertion_type: "nonsense" },
      { slug: "key", text: "The nursery portal API key is sk-live-abcdefghijklmnopqrstuvwxyz0123 and expires in 2027.", kind: "lesson" },
      { slug: "short", text: "Too short.", kind: "lesson" },
    ]) + "\nThat's all.";
    const r = parseCandidates(body, cat, 5);
    expect(r.error).toBeUndefined();
    expect(r.dropped).toBe(2);
    expect(r.facts).toHaveLength(2);
    expect(r.facts![0]).toMatchObject({ slug: "serviceberry-swap", entity: "Cedar Hollow Estates", house: "client-a", assertion_type: "decision" });
    // An invented entity falls back to the known name the text names; an invented house is dropped.
    expect(r.facts![1]).toMatchObject({ entity: "Marsh Lane Park", house: null, event_date: null, domain: "delivery", assertion_type: "state" });
  });

  it("treats too many facts and non-JSON as failures, and an empty list as a correct answer", () => {
    expect(parseCandidates("no json here", cat, 5).error).toBe("extract:no_json_array");
    expect(parseCandidates(JSON.stringify(Array(6).fill({ text: "x".repeat(50) })), cat, 5).error).toBe("extract:too_many_facts");
    expect(parseCandidates("[]", cat, 5)).toEqual({ facts: [], dropped: 0 });
  });

  it("recognizes secret-shaped strings", () => {
    expect(looksSecret("connect with postgresql://user:hunter2@db.example.com/x")).toBe(true);
    expect(looksSecret("token ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(true);
    expect(looksSecret("The nursery order dropped from $18,400 to $17,740 on 2026-10-14.")).toBe(false);
  });
});

// ── model providers ───────────────────────────────────────────────────────

describe("model provider selection", () => {
  const exe = process.execPath; // an executable that exists; the fake runner never runs it

  function fakeRunner(stdout: string, code = 0, timedOut = false) {
    const calls: Array<{ argv: string[]; env: Record<string, string>; input: string; cwd: string }> = [];
    const runner: Runner = async (argv, opts) => {
      calls.push({ argv, env: opts.env, input: opts.input, cwd: opts.cwd });
      return { code, stdout, stderr: "", timedOut };
    };
    return { runner, calls };
  }

  it("none disables model work", () => {
    expect(selectProvider({ provider: "none", timeoutSeconds: 5 }, { env: {} })).toBeNull();
  });

  it("claude-cli runs claude -p with a small model, no tools, no MCP, no saved session, in a fenced environment", async () => {
    const { runner, calls } = fakeRunner(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "[]" }));
    const env = { HOME: "/home/rosa", PATH: "/usr/bin", MEMORY_DATABASE_URL: "postgresql://x:y@h/db", ANTHROPIC_API_KEY: "should-not-pass" };
    const p = selectProvider({ provider: "claude-cli", command: exe, timeoutSeconds: 5 }, { env, runner })!;
    expect(await p.complete("PROMPT")).toEqual({ text: "[]" });
    expect(calls[0].argv).toEqual(claudeArgv(exe, "haiku"));
    // Isolated from the user's own Claude Code: the transcript is the prompt, and
    // none of the user's hooks, plugins, MCP servers, tools or skills may see it.
    expect(calls[0].argv).toEqual([exe, "-p", "--model", "haiku", "--output-format", "json",
      "--setting-sources", "project", "--settings", "{\"disableAllHooks\":true}",
      "--strict-mcp-config", "--mcp-config", "{\"mcpServers\":{}}",
      "--tools", "", "--disable-slash-commands", "--no-session-persistence"]);
    expect(calls[0].argv).not.toContain("--bare"); // --bare would drop subscription auth
    expect(calls[0].input).toBe("PROMPT");
    expect(calls[0].env).toMatchObject({ HOME: "/home/rosa", MYCOBRAIN_MEMORY_HARVEST_CHILD: "1", MEMORY_HARVEST_CHILD: "1" });
    expect(calls[0].env.MEMORY_DATABASE_URL).toBeUndefined();
    expect(calls[0].env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(calls[0].cwd).not.toBe(process.cwd());
  });

  it("codex-cli runs codex exec read-only and ephemeral, and reads the last agent message", async () => {
    const out = [
      { type: "thread.started" }, { type: "item.completed", item: { type: "reasoning", text: "thinking" } },
      { type: "item.completed", item: { type: "agent_message", text: "[{\"slug\":\"a\"}]" } },
    ].map((e) => JSON.stringify(e)).join("\n");
    const { runner, calls } = fakeRunner(out);
    const p = selectProvider({ provider: "codex-cli", command: exe, model: "small-model", timeoutSeconds: 5 }, { env: { HOME: "/h" }, runner })!;
    expect(await p.complete("P")).toEqual({ text: "[{\"slug\":\"a\"}]" });
    expect(calls[0].argv).toEqual(codexArgv(exe, "small-model"));
    expect(calls[0].argv).toEqual(expect.arrayContaining(["exec", "--ephemeral", "--sandbox", "read-only", "-m", "small-model"]));
    expect(calls[0].argv).toEqual([exe, "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
      "--sandbox", "read-only", "-m", "small-model", "-c", "features.hooks=false", "-c", "web_search=\"disabled\"",
      "-c", "model_reasoning_effort=\"low\"", "--json", "-"]);
  });

  it("maps failures to short kinds and never returns the child's output as an error", async () => {
    expect(await selectProvider({ provider: "claude-cli", command: "/nonexistent/claude", timeoutSeconds: 5 }, { env: {} })!.complete("p"))
      .toEqual({ error: "provider:unavailable" });
    const timeout = fakeRunner("", null as unknown as number, true);
    expect(await selectProvider({ provider: "claude-cli", command: exe, timeoutSeconds: 1 }, { env: {}, runner: timeout.runner })!.complete("p"))
      .toEqual({ error: "provider:timeout" });
    const auth = fakeRunner("Please run /login: OAuth token expired", 1);
    expect(await selectProvider({ provider: "claude-cli", command: exe, timeoutSeconds: 1 }, { env: {}, runner: auth.runner })!.complete("p"))
      .toEqual({ error: "provider:auth" });
    expect(parseClaudeOutput("not json")).toEqual({ error: "provider:invalid_envelope" });
    expect(parseCodexOutput(JSON.stringify({ type: "item.completed", item: { type: "command_execution" } }))).toEqual({ error: "provider:unexpected_tool_use" });
    expect(parseCodexOutput(JSON.stringify({ type: "turn.failed", error: { message: "rate limit exceeded" } }))).toEqual({ error: "provider:capacity" });
  });

  it("API providers read the key through a reference and send it only as a header", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(JSON.stringify({ content: [{ type: "text", text: "[]" }] }), { status: 200 });
    };
    const p = selectProvider({ provider: "anthropic-api", apiKeyRef: "env:MY_KEY", timeoutSeconds: 5 }, { env: { MY_KEY: "k-123" }, fetchImpl })!;
    expect(await p.complete("hello")).toEqual({ text: "[]" });
    expect(seen[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect((seen[0].init.headers as Record<string, string>)["x-api-key"]).toBe("k-123");
    expect(String(seen[0].init.body)).not.toContain("k-123");
    const missing = selectProvider({ provider: "openai-api", timeoutSeconds: 5 }, { env: {}, fetchImpl })!;
    expect(await missing.complete("hello")).toEqual({ error: "provider:auth" });
  });

  it("the child environment carries the harvest-child marker the hooks honor", () => {
    expect(childEnv({ HOME: "/h", SECRET_THING: "x" })).toEqual({ HOME: "/h", MYCOBRAIN_MEMORY_HARVEST_CHILD: "1", MEMORY_HARVEST_CHILD: "1" });
  });

  it("the worker picks the configured provider, defaulting to the user's claude CLI", () => {
    const env = tempEnv();
    expect(workerSettings(env, {}).harvest.provider).toBe("claude-cli");
    expect(workerSettings(env, { harvest: { provider: "codex-cli", model: "m" } }).dream).toMatchObject({ provider: "codex-cli", model: "m" });
    expect(workerSettings(env, { harvest: { provider: "none" }, dream: { provider: "anthropic-api" } }).dream.provider).toBe("anthropic-api");
  });
});

// ── embeddings ────────────────────────────────────────────────────────────

describe("embedder", () => {
  it("embeds documents with the nomic document prefix and rejects wrong-sized vectors", async () => {
    const bodies: string[] = [];
    const vec = Array.from({ length: 768 }, () => 0.1);
    const fetchImpl = async (_url: string, init: RequestInit) => {
      bodies.push(String(init.body));
      return new Response(JSON.stringify({ embeddings: [vec, vec] }), { status: 200 });
    };
    const s = workerSettings(tempEnv(), {}).embed;
    const e = makeEmbedder(s, {}, fetchImpl)!;
    expect(e).toMatchObject({ provider: "ollama", model: "nomic-embed-text", dimensions: 768 });
    expect(await e.embedDocuments(["a", "b"])).toHaveLength(2);
    expect(JSON.parse(bodies[0]).input).toEqual(["search_document: a", "search_document: b"]);
    expect(await e.embedDocuments(["only one"])).toBeNull(); // count mismatch
    expect(asVector([0.1234567, 1])).toBe("[0.123457,1.000000]");
  });

  it("returns null quietly when the provider is unreachable, and none disables it", async () => {
    const s = workerSettings(tempEnv(), {}).embed;
    const e = makeEmbedder(s, {}, async () => { throw new Error("ECONNREFUSED"); })!;
    expect(await e.embedDocuments(["a"])).toBeNull();
    expect(makeEmbedder({ ...s, provider: "none" }, {})).toBeNull();
  });
});

// ── dream helpers ─────────────────────────────────────────────────────────

describe("dream findings", () => {
  it("groups exact copies within one scope and never across scopes", () => {
    const a = atom({ assertion_id: "a", content: "Marsh Lane Park watering must end by 6 a.m. under the city rule." });
    const b = atom({ assertion_id: "b", content: "Marsh Lane Park watering must end by 6 a.m. under the city rule", confidence: 0.9 });
    const c = atom({ assertion_id: "c", content: a.content, house_slug: "unassigned" });
    const { groups } = findDuplicates([a, b, c]);
    expect(groups).toHaveLength(1);
    expect(groups[0].survivor.assertion_id).toBe("b"); // higher confidence survives
    expect(groups[0].redundant.map((r) => r.assertion_id)).toEqual(["a"]);
  });

  it("never treats a changed figure, date or polarity as the same fact", () => {
    expect(substance("The order is $18,400.")).not.toBe(substance("The order is $17,740."));
    expect(substance("Delivered on 2026-10-14.")).not.toBe(substance("Delivered on 2026-10-15."));
    expect(substance("The client approved the swap.")).not.toBe(substance("The client did not approve the swap."));
    expect(factKey("  Two  spaces. ")).toBe("Two spaces");
  });

  it("accepts only strict, unambiguous duplicate verdicts", () => {
    expect([...validVerdicts('[{"pair":1,"keep":"A","why":"same"}]', 2)]).toEqual([[1, { keep: "A", why: "same" }]]);
    expect(validVerdicts('Sure! [{"pair":1,"keep":"A","why":"same"}]', 2).size).toBe(0);
    expect(validVerdicts('[{"pair":1,"keep":"A","why":"x"},{"pair":1,"keep":"B","why":"y"}]', 2).size).toBe(0);
    expect(validVerdicts('[{"pair":3,"keep":"A","why":"x"}]', 2).size).toBe(0);
    expect(validVerdicts('[{"pair":1,"keep":"A","why":"x","extra":1}]', 2).size).toBe(0);
  });

  it("finds facts on a clock nobody restarted, and unfiled facts naming two entities", () => {
    const now = new Date("2026-11-20T00:00:00Z");
    const stale = atom({ assertion_id: "s", volatility: "perishable", recorded_at: new Date("2026-10-01T00:00:00Z") });
    const fresh = atom({ assertion_id: "f", volatility: "perishable", recorded_at: new Date("2026-11-15T00:00:00Z") });
    expect(findStale([stale, fresh], { perishable: 14 }, now).map((x) => x.row.assertion_id)).toEqual(["s"]);
    const unfiled = atom({ assertion_id: "u", entity_name: null, content: "Cedar Hollow Estates referred Marsh Lane Park to us in October 2026." });
    expect(findUnfiled([unfiled], ["Cedar Hollow Estates", "Marsh Lane Park"])[0].named).toEqual(["Cedar Hollow Estates", "Marsh Lane Park"]);
  });

  it("admits a pattern only with two entities of evidence and no entity or house named", () => {
    const groups = new Map([["Cedar Hollow Estates", [atom({})]], ["Marsh Lane Park", [atom({})]]]);
    const forbidden = ["Cedar Hollow Estates", "Marsh Lane Park", "client-a"];
    const ok = admissible({ pattern: "Two clients accepted a cheaper native substitute once root risk near hardscape was explained.",
      entities: ["Cedar Hollow Estates", "Marsh Lane Park"] }, groups, forbidden);
    expect(ok).toMatchObject({ entities: ["Cedar Hollow Estates", "Marsh Lane Park"] });
    expect(admissible({ pattern: "Marsh Lane Park and another client both pushed back on irrigation costs this autumn.",
      entities: ["Cedar Hollow Estates", "Marsh Lane Park"] }, groups, forbidden)).toEqual({ why: "names a known entity or house" });
    expect(admissible({ pattern: "One client keeps asking for PDFs instead of spreadsheets for every change.",
      entities: ["Cedar Hollow Estates"] }, groups, forbidden)).toMatchObject({ why: expect.stringContaining("needs 2") });
  });

  it("keeps only current rows and finds each entity's one house", () => {
    expect(isCurrent(atom({ status: "superseded" }))).toBe(false);
    expect(isCurrent(atom({ successor_assertion_id: "x" }))).toBe(false);
    expect(isCurrent(atom({}))).toBe(true);
    const p = placements([atom({}), atom({ entity_name: "Split", house_slug: "a" }), atom({ entity_name: "Split", house_slug: "b" })]);
    expect(p.get("Cedar Hollow Estates")).toBe("client-a");
    expect(p.has("Split")).toBe(false);
  });
});

// ── logs ──────────────────────────────────────────────────────────────────

describe("worker logs", () => {
  it("are JSON lines with counts and kinds, scrubbed and clipped", () => {
    const lines: string[] = [];
    const log = makeLogger((l) => lines.push(l));
    log.warn("task.done", { task: "harvest", error: "postgresql://u:pw@h/db password=hunter2\nsecond line", counts: { written: 3 } });
    const row = JSON.parse(lines[0]);
    expect(row).toMatchObject({ level: "warn", event: "task.done", task: "harvest", counts: { written: 3 } });
    expect(lines[0]).not.toContain("hunter2");
    expect(lines[0]).not.toContain("pw@");
    expect(lines[0]).not.toContain("second line");
    expect(scrub("x".repeat(500))).toHaveLength(120);
  });
});

// ── the worker loop ───────────────────────────────────────────────────────

describe("worker loop", () => {
  it("allows one worker at a time and breaks a lock left by a dead process", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-lock-"));
    const first = acquireWorkerLock(dir);
    expect(first.ok).toBe(true);
    const second = acquireWorkerLock(dir, process.pid + 1);
    expect(second).toEqual({ ok: false, holder: process.pid });
    if (first.ok) first.release();
    // A lock whose owner no longer exists.
    fs.mkdirSync(path.join(dir, "worker.lock"));
    fs.writeFileSync(path.join(dir, "worker.lock", "pid"), "999999");
    const third = acquireWorkerLock(dir);
    expect(third.ok).toBe(true);
    if (third.ok) third.release();
  });

  it("backs off by doubling, up to the cap", () => {
    expect(backoffSeconds(120, 0, 1800)).toBe(120);
    expect(backoffSeconds(120, 1, 1800)).toBe(240);
    expect(backoffSeconds(120, 3, 1800)).toBe(960);
    expect(backoffSeconds(120, 9, 1800)).toBe(1800);
  });

  it("--once with the store down: records each task, backs off, logs no content, exits 1", async () => {
    const env = configured({ embed: { provider: "ollama" } });
    const queue = path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl");
    enqueueHarvest(queue, entry(CLAUDE_FIXTURE));
    const lines: string[] = [];
    const io = makeIo({ ...env, MYCOBRAIN_MEMORY_NO_RETRY: "1" });
    const code = await runWorker(io, { once: true, only: null, signal: new AbortController().signal }, {
      harvestModel: new FakeModel(() => "[]"),
      embedder: { provider: "ollama", model: "nomic-embed-text", dimensions: 768, embedDocuments: async () => null },
      log: makeLogger((l) => lines.push(l)),
    });
    expect(code).toBe(1);
    const state = readState(env.MYCOBRAIN_STATE_DIR as string);
    expect(state.pid).toBeNull();
    expect(state.tasks.harvest).toMatchObject({ last_outcome: "error", last_error: "store unreachable", consecutive_failures: 1 });
    expect(state.tasks.embed).toMatchObject({ last_outcome: "error", last_error: "store unreachable" });
    expect(state.tasks.outbox).toMatchObject({ last_outcome: "skipped" });
    expect(state.tasks.dream).toBeUndefined(); // off by default
    const log = lines.join("\n");
    expect(log).toContain('"backoff_seconds":600');
    expect(log).not.toContain("serviceberry");
    expect(log).not.toContain("unit-credential-value");
    expect(fs.existsSync(path.join(env.MYCOBRAIN_STATE_DIR as string, "worker.lock"))).toBe(false);
  });

  it("stops cleanly on a signal and releases the lock", async () => {
    const env = configured({ harvest: { provider: "none" }, embed: { provider: "none" } });
    const controller = new AbortController();
    const done = runWorker(makeIo(env), { once: false, only: ["outbox", "harvest"], signal: controller.signal }, { log: makeLogger(() => undefined) });
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(path.join(env.MYCOBRAIN_STATE_DIR as string, "worker.lock"))).toBe(true);
    controller.abort();
    expect(await done).toBe(0);
    expect(fs.existsSync(path.join(env.MYCOBRAIN_STATE_DIR as string, "worker.lock"))).toBe(false);
    expect(readState(env.MYCOBRAIN_STATE_DIR as string).tasks.harvest?.last_outcome).toBe("disabled");
  });

  it("a second worker exits without running anything", async () => {
    const env = configured();
    const held = acquireWorkerLock(env.MYCOBRAIN_STATE_DIR as string);
    const io = makeIo(env);
    expect(await runWorker(io, { once: true, only: null, signal: new AbortController().signal }, { log: makeLogger(() => undefined) })).toBe(1);
    expect(io.stderr.join("")).toContain("another worker is already running");
    if (held.ok) held.release();
  });

  it("rejects an unknown --only task", async () => {
    const io = makeIo(configured());
    expect(await run(["worker", "--once", "--only", "everything"], io)).toBe(2);
  });

  it("worker --once says what each task did on the terminal (counts and kinds only)", async () => {
    const env = configured({ harvest: { provider: "none" }, embed: { provider: "none" } });
    enqueueHarvest(path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl"), entry("/t/a.jsonl"));
    const io = makeIo(env);
    await runWorker(io, { once: true, only: ["harvest"], signal: new AbortController().signal }, { log: makeLogger(() => undefined) });
    expect(io.stdout).toEqual(["harvest: disabled (still_queued 1)"]);
    expect(onceLine("outbox", { outcome: "error", transport: true, error: "store unreachable", counts: { attempted: 1, committed: 0 } }))
      .toBe("outbox: error (store unreachable, attempted 1)");
  });

  it("health reports worker status: last run, queue depth, outbox depth", async () => {
    const env = configured({ harvest: { provider: "none" }, embed: { provider: "none" } });
    enqueueHarvest(path.join(env.MYCOBRAIN_STATE_DIR as string, "harvest-queue.jsonl"), entry("/t/a.jsonl"));
    await runWorker(makeIo(env), { once: true, only: ["harvest"], signal: new AbortController().signal }, { log: makeLogger(() => undefined) });
    const io = makeIo({ ...env, MYCOBRAIN_MEMORY_NO_RETRY: "1" });
    await run(["health"], io);
    const report = JSON.parse(io.stdout.join("\n"));
    expect(report.worker).toMatchObject({
      running: false, harvest_queue_depth: 1, outbox_depth: 0, harvest_provider: "none", dream_enabled: false,
      tasks: { harvest: { enabled: true, last_outcome: "disabled" }, dream: { enabled: false, last_run_at: null } },
    });
  });
});

// ── config ────────────────────────────────────────────────────────────────

describe("worker config", () => {
  it("has sane defaults: harvest, embed and outbox on; Dream and backups off", () => {
    const s = workerSettings(tempEnv(), {});
    expect(s.intervals).toEqual({ outbox: 120, harvest: 300, embed: 600, dream: 86400, backup: 86400 });
    expect(s.embed).toMatchObject({ provider: "ollama", model: "nomic-embed-text", url: "http://127.0.0.1:11434" });
    expect(s.dream).toMatchObject({ enabled: false, binding: "dream", reviewBinding: "review", applyApprovedMerges: false });
    expect(s.backup.enabled).toBe(false);
    expect(workerSettings(tempEnv(), { embed: { provider: "openai" } }).embed).toMatchObject({ model: "text-embedding-3-small", url: "https://api.openai.com" });
  });

  it("config set writes nested worker keys as JSON and refuses secrets", async () => {
    const env = tempEnv();
    expect(await run(["config", "set", "dream.enabled", "true"], makeIo(env))).toBe(0);
    expect(await run(["config", "set", "worker.intervals.harvest", "600"], makeIo(env))).toBe(0);
    expect(await run(["config", "set", "harvest.provider", "codex-cli"], makeIo(env))).toBe(0);
    expect(await run(["config", "set", "backup.databaseUrlRef", "env:MEMORY_ADMIN_URL"], makeIo(env))).toBe(0);
    expect(loadConfig(env)).toMatchObject({
      dream: { enabled: true }, worker: { intervals: { harvest: 600 } }, harvest: { provider: "codex-cli" },
      backup: { databaseUrlRef: "env:MEMORY_ADMIN_URL" },
    });
    expect(await run(["config", "set", "harvest.apiKey", "sk-abc"], makeIo(env))).toBe(2);
    expect(await run(["config", "set", "backup.databaseUrl", "postgresql://a:b@h/d"], makeIo(env))).toBe(2);
    expect(await run(["config", "set", "harvest.apiKeyRef", "sk-abc"], makeIo(env))).toBe(2);
  });
});

// ── backup ────────────────────────────────────────────────────────────────

describe("backup", () => {
  it("skips with a clear message when pg_dump is absent", async () => {
    const env = tempEnv({ PATH: "/nonexistent", HOME: "/nonexistent-home" });
    const r = await runBackup(env, workerSettings(env, {}).backup);
    // pg_dump may be installed in a standard location on the test machine; either way no connection is configured.
    expect(r.outcome).toBe("skipped");
    expect(r.reason).toMatch(/pg_dump is not installed|no backup connection/);
  });

  it("passes the password through the environment, not the argument list", () => {
    const env = pgEnv("postgresql://admin:s%40cret@db.local:6543/memdb?sslmode=require", { HOME: "/h" });
    expect(env).toMatchObject({ PGHOST: "db.local", PGPORT: "6543", PGUSER: "admin", PGPASSWORD: "s@cret", PGDATABASE: "memdb", PGSSLMODE: "require" });
  });

  it("rotates to the newest N dumps and ignores other files", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-backup-"));
    const names = ["memory-20261010T000000Z.dump", "memory-20261011T000000Z.dump", "memory-20261012T000000Z.dump", "notes.txt"];
    names.forEach((n, i) => {
      fs.writeFileSync(path.join(dir, n), "x");
      const t = Date.now() / 1000 - (10 - i) * 60;
      fs.utimesSync(path.join(dir, n), t, t);
    });
    expect(rotate(dir, 2)).toEqual({ kept: 2, removed: 1 });
    expect(fs.readdirSync(dir).sort()).toEqual(["memory-20261011T000000Z.dump", "memory-20261012T000000Z.dump", "notes.txt"]);
  });
});

// ── service files ─────────────────────────────────────────────────────────

describe("service files (rendered only; never installed by tests)", () => {
  const spec: ServiceSpec = {
    node: "/usr/local/bin/node",
    script: "/opt/mycobrain/dist/memory-cli/main.js",
    logFile: "/Users/rosa/.local/state/mycobrain/logs/worker.service.log",
    path: "/usr/local/bin:/usr/bin:/bin",
    env: { MYCOBRAIN_MEMORY_CONFIG: "/Users/rosa/.config/mycobrain/memory.json" },
  };

  it("renders one launchd agent that runs the worker", () => {
    const plist = renderLaunchd(spec);
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toMatch(/<string>\/usr\/local\/bin\/node<\/string>\s*<string>\/opt\/mycobrain\/dist\/memory-cli\/main.js<\/string>\s*<string>worker<\/string>/);
    expect(plist).toContain("<key>MYCOBRAIN_MEMORY_CONFIG</key>");
    expect(plist).toContain("<key>RunAtLoad</key>");
    expect(plist).not.toMatch(/credential|password|DATABASE_URL/i);
  });

  it("renders one systemd user unit that runs the worker", () => {
    const unit = renderSystemd({ ...spec, script: "/opt/my brain/main.js" });
    expect(unit).toContain('ExecStart=/usr/local/bin/node "/opt/my brain/main.js" worker');
    expect(unit).toContain("Environment=PATH=/usr/local/bin:/usr/bin:/bin");
    expect(unit).toContain("Restart=on-failure");
    expect(unit).toContain("WantedBy=default.target");
  });

  it("targets the user's own service directory", () => {
    expect(servicePath("launchd", { HOME: "/Users/rosa" })).toBe(`/Users/rosa/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
    expect(servicePath("systemd", { HOME: "/home/rosa" })).toBe("/home/rosa/.config/systemd/user/mycobrain-memory-worker.service");
  });

  it("service print writes nothing", async () => {
    const env = tempEnv();
    const io = makeIo(env);
    expect(await run(["service", "print", "--platform", "systemd"], io)).toBe(0);
    expect(io.stdout.join("")).toContain("[Service]");
    expect(fs.existsSync(path.join(env.HOME, ".config", "systemd"))).toBe(false);
    expect(fs.existsSync(path.join(env.HOME, "Library"))).toBe(false);
  });
});
