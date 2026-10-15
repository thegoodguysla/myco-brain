import { describe, expect, it } from "vitest";
import {
  getMemoryContext, MemoryContextInput, READ_CONTEXT_SQL, READ_HYBRID_SQL, REGISTER_MODEL_SQL,
} from "./portable-memory-context.js";

const identity = { credential: "c".repeat(40), audience: "mcp.claude" };

function recordingClient(rows: Record<string, unknown>[] = [], owner: string | null = "alex") {
  const calls: Array<[string, unknown[]]> = [];
  return {
    calls,
    query: async (sql: string, values: unknown[] = []) => {
      calls.push([sql, values]);
      if (sql.includes("memory.owner_principal()")) return { rows: [{ principal_id: owner }] };
      return { rows };
    },
  };
}

describe("brain_memory_context", () => {
  it("passes the server credential and audience, never anything from the tool input", async () => {
    const client = recordingClient();
    await getMemoryContext(client, identity, MemoryContextInput.parse({
      query: "Tuesday calls",
      house: "client-a",
      entity: "Northwind Labs",
      fact_type: "dossier",
      limit: 5,
      credential: "attacker-credential-0123456789abcdef",
      audience: "mcp.attacker",
    }));

    const [sql, values] = client.calls[0];
    expect(sql).toBe(READ_CONTEXT_SQL);
    expect(values[0]).toBe(identity.credential);
    expect(values[1]).toBe("mcp.claude");
    expect(values[2]).toBe("tuesday or calls");
    expect(values[5]).toBe("client-a");
    expect(values[6]).toBe("Northwind Labs");
    expect(values[10]).toBe("dossier");
    expect(values[12]).toBe(5);
    expect(values).toHaveLength(13);
  });

  it("treats a missing query as filter-only listing, defaults as_of to now, and names the store's owner", async () => {
    const client = recordingClient([], "jordan");
    const before = Date.now();
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({
      client_scope: "website-relaunch",
    }));
    const [, values] = client.calls[0];
    expect(values[2]).toBeNull();
    expect(values[4]).toBeNull();
    expect(Date.parse(String(values[3]))).toBeGreaterThanOrEqual(before);
    expect(result.store).toBe("portable-memory");
    expect(result.principal_id).toBe("jordan");
    expect(result.known_at).toBeUndefined();
  });

  it("forwards known_at and echoes it in the result", async () => {
    const client = recordingClient();
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({
      query: "adapter",
      as_of: "2026-08-20T00:00:00.000Z",
      known_at: "2026-08-20T00:00:00.000Z",
    }));
    expect(client.calls[0][1][4]).toBe("2026-08-20T00:00:00.000Z");
    expect(result.as_of).toBe("2026-08-20T00:00:00.000Z");
    expect(result.known_at).toBe("2026-08-20T00:00:00.000Z");
  });

  it("maps database rows into cited assertions with numeric scores", async () => {
    const client = recordingClient([{
      assertion_id: "00000000-0000-4000-8000-000000000010",
      content: "The owner prefers Tuesday morning calls.",
      event_date: new Date("2026-09-01T00:00:00Z"),
      effective_from: new Date("2026-09-01T00:00:00Z"),
      effective_to: null,
      recorded_at: new Date("2026-09-02T10:00:00Z"),
      status: "active",
      house_slug: "acme-studio",
      client_scope: null,
      task_scope: null,
      entity_name: null,
      entity_kind: null,
      second_entity_name: null,
      relation: "internal",
      lifecycle: "active",
      fact_type: "assertion",
      assertion_type: "preference",
      domain: "personal",
      volatility: "slow",
      attestation: "reported",
      sensitivity: "normal",
      authority_rank: 2,
      confidence: "0.75",
      confirmations: 1,
      last_confirmed: new Date("2026-09-02T10:00:00Z"),
      derived: false,
      canonical_ref: null,
      agent_id: null,
      source_kind: "manual",
      source_external_ref: "verify://normal",
      source_recorded_at: new Date("2026-09-02T09:00:00Z"),
      source_locator: null,
      successor_assertion_id: null,
      score: "0.0607927",
    }]);
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({ query: "Tuesday" }));
    expect(result.assertions).toHaveLength(1);
    const [assertion] = result.assertions;
    expect(assertion.event_date).toBe("2026-09-01");
    expect(assertion.effective_to).toBeNull();
    expect(assertion.source).toEqual({
      kind: "manual", ref: "verify://normal", recorded_at: "2026-09-02T09:00:00.000Z", locator: null,
    });
    expect(assertion.classification.house).toBe("acme-studio");
    expect(assertion.classification.confidence).toBe(0.75);
    expect(assertion.classification.authority_rank).toBe(2);
    expect(assertion.score).toBeCloseTo(0.0607927);
  });

  it("rejects filters that could not be slugs or valid fact types", () => {
    expect(() => MemoryContextInput.parse({ house: "Acme Studio" })).toThrow();
    expect(() => MemoryContextInput.parse({ fact_type: "decision" })).toThrow();
    expect(() => MemoryContextInput.parse({ limit: 500 })).toThrow();
    expect(() => MemoryContextInput.parse({ as_of: "yesterday" })).toThrow();
  });

  it("finds a fact from a plain question: the words are ORed, as the CLI and hooks do", async () => {
    const client = recordingClient();
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({
      query: "What tree are we using for the Riverton plaza, and why?",
    }));
    const [sql, values] = client.calls[0];
    expect(sql).toBe(READ_CONTEXT_SQL);
    // Not websearch_to_tsquery's "tree & riverton & plaza": any of them may match.
    expect(values[2]).toBe("tree or riverton or plaza");
    expect(result.retrieval).toBe("lexical");
    expect(result.matched_terms).toBe("tree or riverton or plaza");
  });

  it("match all keeps the strict all-words search; a stop-word-only question lists by filters", async () => {
    const strict = recordingClient();
    await getMemoryContext(strict, identity, MemoryContextInput.parse({ query: "Riverton plaza tree", match: "all" }));
    expect(strict.calls[0][1][2]).toBe("Riverton plaza tree");
    const vague = recordingClient();
    await getMemoryContext(vague, identity, MemoryContextInput.parse({ query: "what is it?" }));
    expect(vague.calls[0][1][2]).toBeNull();
  });

  it("ranks on meaning too when an embedder answers (the hybrid read), and fills full records from the lexical one", async () => {
    const calls: Array<[string, unknown[]]> = [];
    const full = { assertion_id: "a1", content: "Plaza tree is eastern redbud.", event_date: "2026-10-14", effective_from: new Date("2026-10-14T00:00:00Z"),
      effective_to: null, recorded_at: new Date("2026-10-14T01:00:00Z"), status: "active", source_kind: "manual", source_external_ref: "x#1",
      source_recorded_at: new Date("2026-10-14T01:00:00Z"), source_locator: null, house_slug: "riverton-parks", fact_type: "assertion",
      assertion_type: "decision", domain: "delivery", lifecycle: "active", volatility: "slow", attestation: "reported", sensitivity: "normal",
      authority_rank: 2, confidence: 0.75, confirmations: 1, last_confirmed: new Date("2026-10-14T01:00:00Z"), derived: false, score: 0.1 };
    const semanticOnly = { assertion_id: "a2", content: "Serviceberry is backordered.", event_date: "2026-10-13", recorded_at: new Date("2026-10-13T01:00:00Z"),
      house_slug: "riverton-parks", entity_name: null, fact_type: "assertion", assertion_type: "state", domain: "delivery",
      authority_rank: 2, confidence: 0.75, canonical_ref: "r2", source_kind: "manual", source_locator: null, score: 0.5 };
    const client = {
      query: async (sql: string, values: unknown[] = []) => {
        calls.push([sql, values]);
        if (sql === REGISTER_MODEL_SQL) return { rows: [{ id: "00000000-0000-4000-8000-0000000000aa" }] };
        if (sql === READ_HYBRID_SQL) return { rows: [{ ...semanticOnly }, { assertion_id: "a1", content: full.content, recorded_at: full.recorded_at, fact_type: "assertion", assertion_type: "decision", domain: "delivery", authority_rank: 2, confidence: 0.75, source_kind: "manual", score: 0.4 }] };
        if (sql === READ_CONTEXT_SQL) return { rows: [full] };
        return { rows: [{ principal_id: "rosa" }] };
      },
    };
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({
      query: "What tree are we using for the Riverton plaza, and why?", limit: 5,
    }), { embed: async () => ({ vector: "[0.1]", model: "nomic-embed-text" }) });
    expect(result.retrieval).toBe("hybrid");
    const hybrid = calls.find(([sql]) => sql === READ_HYBRID_SQL)?.[1] ?? [];
    expect(hybrid[2]).toBe("tree or riverton or plaza");
    expect(hybrid[3]).toBe("[0.1]");
    expect(hybrid[4]).toBe("00000000-0000-4000-8000-0000000000aa");
    expect(hybrid.at(-1)).toBe(5);
    expect(result.assertions.map((a) => a.assertion_id)).toEqual(["a2", "a1"]);
    expect(result.assertions[1].effective_from).toBe("2026-10-14T00:00:00.000Z");
    expect(result.assertions[1].score).toBeCloseTo(0.4);
    expect(result.assertions[0].effective_from).toBeNull();
    expect(result.assertions[0].content).toBe("Serviceberry is backordered.");
  });

  it("falls back to words when the embedder does not answer", async () => {
    const client = recordingClient();
    const result = await getMemoryContext(client, identity, MemoryContextInput.parse({ query: "plaza tree" }), { embed: async () => null });
    expect(result.retrieval).toBe("lexical");
    expect(client.calls[0][0]).toBe(READ_CONTEXT_SQL);
  });
});
