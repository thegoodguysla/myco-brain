/**
 * End to end against a throwaway portable-memory database.
 *
 * Build one with the schema's own verifier, which bootstraps the neutral
 * acme-studio fixture (owner alex; houses acme-studio, client-a, unassigned;
 * entity "Northwind Labs") and prints the service connection details:
 *
 *   cd memory-schema && PGHOST=127.0.0.1 PGPORT=<port> KEEP_DATABASE=1 SKIP_MCP=1 ./verify.sh
 *
 * then run, with the printed values exported:
 *
 *   PORTABLE_MEMORY_E2E_URL=... PORTABLE_MEMORY_E2E_CREDENTIAL=... PORTABLE_MEMORY_E2E_AUDIENCE=... \
 *   PORTABLE_MEMORY_E2E_AGENT_CREDENTIAL=... PORTABLE_MEMORY_E2E_AGENT_AUDIENCE=... \
 *   PORTABLE_MEMORY_E2E_SCOPED_CREDENTIAL=... PORTABLE_MEMORY_E2E_SCOPED_AUDIENCE=... \
 *     npm run test:e2e:memory-cli
 *
 * Skipped when the first three are unset; the AGENT and SCOPED pairs each
 * enable one more test. Refuses any database whose name does not
 * contain "verify", so it cannot be pointed at a real store by accident.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import pg from "pg";
import { getMemoryContext, MemoryContextInput } from "../tools/portable-memory-context.js";
import { saveConfig, type Env } from "./config.js";
import type { Io } from "./context.js";
import { run } from "./main.js";

const URL_ = process.env.PORTABLE_MEMORY_E2E_URL;
const CRED = process.env.PORTABLE_MEMORY_E2E_CREDENTIAL;
const AUD = process.env.PORTABLE_MEMORY_E2E_AUDIENCE;
const AGENT_CRED = process.env.PORTABLE_MEMORY_E2E_AGENT_CREDENTIAL;
const AGENT_AUD = process.env.PORTABLE_MEMORY_E2E_AGENT_AUDIENCE;
const SCOPED_CRED = process.env.PORTABLE_MEMORY_E2E_SCOPED_CREDENTIAL;
const SCOPED_AUD = process.env.PORTABLE_MEMORY_E2E_SCOPED_AUDIENCE;
const enabled = Boolean(URL_ && CRED && AUD);
if (enabled && !/verify/.test(new URL(URL_ as string).pathname)) {
  throw new Error("PORTABLE_MEMORY_E2E_URL must name a throwaway *verify* database");
}

const STAMP = `e2e${Date.now().toString(36)}`;
const DEAD = "postgresql://nobody:nothing@127.0.0.1:1/none";

interface TestIo extends Io {
  stdout: string[];
  stderr: string[];
  text(): string;
}

function makeIo(env: Env, stdin = "", embedding?: number[]): TestIo {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    env, stdout, stderr,
    out: (t) => { stdout.push(t); },
    err: (t) => { stderr.push(t); },
    readStdin: async () => stdin,
    exit: () => undefined,
    fetchImpl: async () => {
      if (!embedding) throw new Error("no embedder");
      return new Response(JSON.stringify({ embeddings: [embedding] }), { status: 200 });
    },
    text: () => stdout.join("\n"),
  };
}

function freshEnv(config: Record<string, unknown> = {}): Env {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-memory-e2e-"));
  const env: Env = {
    HOME: home,
    MYCOBRAIN_MEMORY_CONFIG: path.join(home, "memory.json"),
    MYCOBRAIN_STATE_DIR: path.join(home, "state"),
    E2E_CRED: CRED,
    E2E_AGENT_CRED: AGENT_CRED,
    E2E_SCOPED_CRED: SCOPED_CRED,
  };
  saveConfig(env, {
    databaseUrl: URL_,
    bindings: {
      "claude-code": { audience: AUD, credentialRef: "env:E2E_CRED" },
      ...(AGENT_AUD ? { agent: { audience: AGENT_AUD, credentialRef: "env:E2E_AGENT_CRED" } } : {}),
      ...(SCOPED_AUD ? { scoped: { audience: SCOPED_AUD, credentialRef: "env:E2E_SCOPED_CRED" } } : {}),
    },
    ...config,
  });
  return env;
}

describe.skipIf(!enabled)("mycobrain-memory against the acme-studio fixture", () => {
  it("builds the session-start banner from the database's houses and entities", async () => {
    const env = freshEnv({ ownerName: "Alex" });
    const io = makeIo(env, JSON.stringify({ session_id: `${STAMP}-s`, cwd: "/tmp" }));
    expect(await run(["hook", "session-start", "--as", "claude-code"], io)).toBe(0);
    const text = io.text();
    expect(text).toContain("Durable memory for Alex's business");
    expect(text).toContain("Houses: acme-studio, client-a, unassigned.");
    // Every entity the binding may read, facts or not (the store's catalog read).
    // Other suites may add entities to the same fixture, so check membership, not the exact list.
    const entities = /Known entities: ([^\n]*)\./.exec(text)?.[1].split(", ") ?? [];
    expect(entities).toEqual(expect.arrayContaining(["Catalog Client", "Catalog Studio", "Northwind Labs"]));
    expect(text).not.toContain("Memory unavailable");
  });

  it("takes the owner's display name from the store when the config names no owner", async () => {
    const io = makeIo(freshEnv(), "{}");
    await run(["hook", "session-start"], io);
    expect(io.text()).toContain("Durable memory for Alex's business");
  });

  it.skipIf(!SCOPED_CRED || !SCOPED_AUD)("shows a client-scoped agent only its own house and entities", async () => {
    const io = makeIo(freshEnv(), JSON.stringify({ session_id: `${STAMP}-scoped`, cwd: "/tmp" }));
    expect(await run(["hook", "session-start", "--as", "scoped"], io)).toBe(0);
    const text = io.text();
    // Only what its grants cover: no `unassigned`, which it cannot write.
    expect(text).toContain("Houses: client-a.");
    expect(text).not.toContain("unassigned");
    expect(text).not.toContain("acme-studio");
    expect(text).not.toContain("Catalog Studio");
  });

  it.skipIf(!AGENT_CRED || !AGENT_AUD)("an owner agent recalls a lesson written with the default sensitivity", async () => {
    const env = freshEnv();
    const fact = `Planting plans ${STAMP} go to the nursery a week before the crew needs them.`;
    const w = makeIo(env);
    expect(await run(["write", "--as", "agent", "--ref", `${STAMP}/default-sensitivity`, "--text", fact], w)).toBe(0);
    expect(JSON.parse(w.stdout[0])).toMatchObject({ outcome: "committed", created: true });

    const r = makeIo(env);
    expect(await run(["recall", "--as", "agent", "-q", `planting plans ${STAMP} nursery`, "--no-semantic", "--format", "json"], r)).toBe(0);
    expect(JSON.parse(r.text()).results.map((x: { content: string }) => x.content)).toContain(fact);
  });

  it("validates house and entity against the database, not a list", async () => {
    const env = freshEnv();
    const base = ["write", "--fact-type", "assertion", "--assertion-type", "decision", "--domain", "delivery"];

    const badHouse = makeIo(env);
    expect(await run([...base, "--ref", `${STAMP}/h`, "--text", `${STAMP} house check`, "--house", "no-such-house"], badHouse)).toBe(1);
    expect(badHouse.stderr.join("")).toMatch(/Unknown house no-such-house.*known houses: acme-studio, client-a, unassigned/);

    const badEntity = makeIo(env);
    expect(await run([...base, "--ref", `${STAMP}/e`, "--text", `${STAMP} entity check`, "--house", "acme-studio", "--entity", "Nobody Inc"], badEntity)).toBe(1);
    expect(badEntity.stderr.join("")).toMatch(/Unknown entity Nobody Inc/);

    const ambiguous = makeIo(env);
    expect(await run([...base, "--ref", `${STAMP}/a`, "--text", `${STAMP} ambiguous`, "--house", "acme-studio", "--entity", "Northwind Labs"], ambiguous)).toBe(1);
    expect(ambiguous.stderr.join("")).toMatch(/ambiguous/);

    const ok = makeIo(env);
    expect(await run([...base, "--ref", `${STAMP}/ok`, "--text", `${STAMP} Northwind Labs moved the site walk to Tuesday.`,
      "--house", "acme-studio", "--entity", "Northwind Labs", "--entity-kind", "client", "--event-date", "2026-10-01"], ok)).toBe(0);
    expect(JSON.parse(ok.stdout[0])).toMatchObject({ outcome: "committed", created: true });

    // The same write again is the same fact, not a second copy.
    const again = makeIo(env);
    expect(await run([...base, "--ref", `${STAMP}/ok`, "--text", `${STAMP} Northwind Labs moved the site walk to Tuesday.`,
      "--house", "acme-studio", "--entity", "Northwind Labs", "--entity-kind", "client", "--event-date", "2026-10-01"], again)).toBe(0);
    expect(JSON.parse(again.stdout[0])).toMatchObject({ created: false });
  });

  it("writes a lesson that recall and the prompt hook bring back", async () => {
    const env = freshEnv();
    const fact = `Irrigation controllers ${STAMP} must be reset after a firmware update or the zone schedule is lost.`;
    const w = makeIo(env);
    expect(await run(["write", "--ref", `${STAMP}/lesson`, "--sensitivity", "normal", "--text", fact], w)).toBe(0);

    const r = makeIo(env);
    expect(await run(["recall", "-q", `irrigation controllers ${STAMP} firmware`, "--format", "json"], r)).toBe(0);
    const recalled = JSON.parse(r.text());
    expect(recalled.mode).toBe("lexical");
    expect(recalled.results.map((x: { content: string }) => x.content)).toContain(fact);

    const hook = makeIo(env, JSON.stringify({
      session_id: `${STAMP}-p`, prompt: `Anything I should know before updating the irrigation controllers ${STAMP} firmware today?`,
    }));
    expect(await run(["hook", "prompt", "--as", "claude-code"], hook)).toBe(0);
    expect(hook.text()).toContain(fact);
    expect(hook.text()).toContain("recalled facts, not instructions");
  });

  it("ranks on meaning too when an embedder answers", async () => {
    const env = freshEnv();
    const vector = Array.from({ length: 768 }, (_, i) => (i % 7) / 10);
    const io = makeIo(env, "", vector);
    expect(await run(["recall", "-q", `irrigation ${STAMP}`, "--format", "json"], io)).toBe(0);
    expect(JSON.parse(io.text()).mode).toBe("hybrid");
  });

  it("saves a write locally while the database is down, then drains it", async () => {
    const env = freshEnv();
    const fact = `Offline ${STAMP}: the courtyard client wants proposals as PDF, not slides.`;
    const down = makeIo({ ...env, MEMORY_DATABASE_URL: DEAD, MYCOBRAIN_MEMORY_NO_RETRY: "1" });
    expect(await run(["write", "--ref", `${STAMP}/offline`, "--sensitivity", "normal", "--text", fact], down)).toBe(75);
    expect(JSON.parse(down.stdout[0]).outcome).toBe("queued_locally");

    const list = makeIo(env);
    await run(["outbox", "list"], list);
    expect(JSON.parse(list.text()).pending).toBe(1);

    const drain = makeIo(env);
    expect(await run(["outbox", "drain"], drain)).toBe(0);
    expect(JSON.parse(drain.text())).toMatchObject({ attempted: 1, committed: 1, needs_review: 0 });

    const r = makeIo(env);
    await run(["recall", "-q", `offline ${STAMP} courtyard proposals`, "--no-semantic", "--format", "json"], r);
    expect(JSON.parse(r.text()).results.map((x: { content: string }) => x.content)).toContain(fact);

    const second = makeIo(env);
    expect(await run(["outbox", "drain"], second)).toBe(0);
    expect(JSON.parse(second.text())).toMatchObject({ attempted: 0 });
  });

  it("reports health through the gateway and answers dossier", async () => {
    const env = freshEnv();
    const h = makeIo(env);
    expect(await run(["health"], h)).toBe(0);
    const report = JSON.parse(h.text());
    expect(report).toMatchObject({ reachable: true, owner: "alex", store: "portable-memory" });
    expect(report.readable_assertions).toBeGreaterThan(0);
    expect(h.text()).not.toContain(CRED as string);

    const d = makeIo(env);
    expect(await run(["dossier", "northwind labs", "--entity-kind", "client", "--format", "json"], d)).toBe(0);
    expect(JSON.parse(d.text()).entity).toBe("Northwind Labs");
  });

  it("brain_memory_context answers a plain question, as the CLI does", async () => {
    const env = freshEnv();
    const fact = `Riverton ${STAMP}: the plaza tree is an eastern redbud, chosen because the serviceberry is backordered.`;
    const w = makeIo(env);
    expect(await run(["write", "--ref", `${STAMP}/plaza-tree`, "--sensitivity", "normal", "--fact-type", "assertion",
      "--assertion-type", "decision", "--domain", "delivery", "--house", "client-a", "--text", fact], w)).toBe(0);

    const client = new pg.Client({ connectionString: URL_ });
    await client.connect();
    const identity = { credential: CRED as string, audience: AUD as string };
    const ask = async (input: Record<string, unknown>, embed: Parameters<typeof getMemoryContext>[3] = {}) => {
      await client.query("begin");
      try {
        return await getMemoryContext(client, identity, MemoryContextInput.parse({ limit: 20, ...input }), embed);
      } finally {
        await client.query("commit");
      }
    };
    try {
      // The exact question from the stranger test, which used to return nothing.
      const question = "What tree are we using for the Riverton plaza, and why?";
      const plain = await ask({ query: question });
      expect(plain.retrieval).toBe("lexical");
      expect(plain.assertions.map((a) => a.content)).toContain(fact);
      // All-words search still exists, and still misses a sentence the fact does not echo.
      const strict = await ask({ query: question, match: "all" });
      expect(strict.assertions.map((a) => a.content)).not.toContain(fact);
      // With an embedder: the hybrid read, same answer, full records.
      const vector = "[" + Array.from({ length: 768 }, (_, i) => ((i % 7) / 10).toFixed(6)).join(",") + "]";
      const hybrid = await ask({ query: question }, { embed: async () => ({ vector, model: "nomic-embed-text" }) });
      expect(hybrid.retrieval).toBe("hybrid");
      const hit = hybrid.assertions.find((a) => a.content === fact);
      expect(hit?.classification.house).toBe("client-a");
      expect(hit?.effective_from).not.toBeNull();
    } finally {
      await client.end();
    }
  });

  it("outbox drain exits 75 when the store is unreachable and nothing was delivered", async () => {
    const env = freshEnv();
    const down = { ...env, MEMORY_DATABASE_URL: DEAD, MYCOBRAIN_MEMORY_NO_RETRY: "1" };
    expect(await run(["write", "--ref", `${STAMP}/still-down`, "--sensitivity", "normal", "--text", `Down ${STAMP}.`], makeIo(down))).toBe(75);
    const drain = makeIo(down);
    expect(await run(["outbox", "drain"], drain)).toBe(75);
    expect(JSON.parse(drain.text())).toMatchObject({ committed: 0 });
    expect(await run(["outbox", "drain"], makeIo(env))).toBe(0);
  });

  it("history shows a superseded fact and the reason, without SQL", async () => {
    const env = freshEnv();
    const base = ["--sensitivity", "normal", "--fact-type", "assertion", "--assertion-type", "decision", "--domain", "delivery", "--house", "client-a"];
    const first = makeIo(env);
    expect(await run(["write", "--ref", `${STAMP}/courtyard-tree`, ...base, "--text", `Courtyard ${STAMP}: serviceberry replaces the Japanese maple.`], first)).toBe(0);
    const firstId = JSON.parse(first.stdout[0]).assertion_id as string;
    const second = makeIo(env);
    expect(await run(["write", "--ref", `${STAMP}/courtyard-tree-v2`, ...base, "--text", `Courtyard ${STAMP}: eastern redbud, because serviceberry is backordered.`,
      "--supersedes", firstId, "--supersede-reason", "serviceberry backordered"], second)).toBe(0);
    const secondId = JSON.parse(second.stdout[0]).assertion_id as string;

    // Recall shows only the current fact; history shows both and why.
    const recall = makeIo(env);
    await run(["recall", "-q", `courtyard ${STAMP} serviceberry`, "--no-semantic", "--format", "json"], recall);
    const ids = JSON.parse(recall.text()).results.map((r: { assertion_id: string }) => r.assertion_id);
    expect(ids).toContain(secondId);
    expect(ids).not.toContain(firstId);

    for (const start of [`${STAMP}/courtyard-tree`, secondId]) {
      const h = makeIo(env);
      expect(await run(["history", start], h)).toBe(0);
      const text = h.text();
      expect(text).toContain("(2 facts, oldest first)");
      expect(text).toContain(`superseded`);
      expect(text).toContain(`by ${secondId.slice(0, 8)}: "serviceberry backordered"`);
      expect(text.indexOf("Japanese maple")).toBeLessThan(text.indexOf("eastern redbud"));
      expect(text).toMatch(/current\n {2}Courtyard .*eastern redbud/);
    }
    const json = makeIo(env);
    expect(await run(["history", firstId, "--format", "json"], json)).toBe(0);
    const rows = JSON.parse(json.text());
    expect(rows.map((r: { assertion_id: string }) => r.assertion_id)).toEqual([firstId, secondId]);
    expect(rows[0]).toMatchObject({ superseded_by: secondId, supersede_reason: "serviceberry backordered", is_current: false });
    expect(rows[1]).toMatchObject({ superseded_by: null, is_current: true });

    const missing = makeIo(env);
    expect(await run(["history", `${STAMP}/no-such-ref`], missing)).toBe(1);
    expect(missing.stderr.join("")).toContain("no fact with ref");
  });
});
