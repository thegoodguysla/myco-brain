/**
 * brain_memory_context: scoped, bitemporal read from the portable memory store.
 *
 * The caller supplies a query and optional filters. Identity and scope come
 * from the server's own gateway credential; the database checks every row
 * against that binding's read grants, so a filter can narrow a result but
 * never widen it.
 *
 * A query is ranked the way the CLI and the prompt hook rank it, because an
 * agent asks in sentences: "What tree are we using for the Riverton plaza, and
 * why?" The gateway's full-text match ANDs every word, so that sentence finds
 * nothing. By default (match "any") the question is reduced to its distinctive
 * terms joined with OR, so the most matched terms rank highest and none is
 * required. When a local embedder answers, the hybrid read (0005) ranks on
 * meaning as well, exactly as `mycobrain-memory recall` does. match "all"
 * keeps the strict all-words search.
 */
import { z } from "zod";
import { loadConfig } from "../memory-cli/config.js";
import { DEFAULT_EMBED_MODEL, EMBED_DIMENSIONS, EMBED_PROVIDER, embedQuery } from "../memory-cli/embed.js";
import { broaden } from "../memory-cli/query.js";
import {
  readOwnerPrincipal,
  type PortableMemoryConfig,
  type PortableMemoryQueryClient,
} from "../portable-memory-db.js";
import { IsoTimestamp, MemoryFactType, MemorySlug } from "../portable-memory-contract.js";

export const MemoryContextInput = z.object({
  query: z.string().trim().max(2_000).optional(),
  as_of: IsoTimestamp.optional(),
  known_at: IsoTimestamp.optional(),
  house: MemorySlug.optional(),
  entity: z.string().trim().min(1).max(200).optional(),
  entity_kind: MemorySlug.optional(),
  client_scope: z.string().trim().min(1).max(200).optional(),
  task_scope: z.string().trim().min(1).max(200).optional(),
  fact_type: MemoryFactType.optional(),
  agent_id: MemorySlug.optional(),
  match: z.enum(["any", "all"]).default("any"),
  limit: z.number().int().min(1).max(100).default(10),
});

export type MemoryContextInput = z.infer<typeof MemoryContextInput>;

export interface MemoryContextAssertion {
  assertion_id: string;
  content: string;
  event_date: string;
  /** Null only for a fact found on meaning alone, where the hybrid read does not return it. */
  effective_from: string | null;
  effective_to: string | null;
  recorded_at: string;
  status: string | null;
  source: { kind: string; ref: string | null; recorded_at: string | null; locator: string | null };
  classification: {
    house: string | null;
    client_scope: string | null;
    task_scope: string | null;
    entity: string | null;
    entity_kind: string | null;
    second_entity: string | null;
    relation: string | null;
    lifecycle: string | null;
    fact_type: string;
    assertion_type: string;
    domain: string;
    volatility: string | null;
    attestation: string | null;
    sensitivity: string | null;
    authority_rank: number;
    confidence: number;
    confirmations: number | null;
    last_confirmed: string | null;
    derived: boolean;
    canonical_ref: string | null;
    agent_id: string | null;
  };
  successor_assertion_id: string | null;
  score: number;
}

export interface MemoryContextResult {
  mode: "normal";
  /** How the query was ranked: on meaning and words, or on words only. */
  retrieval: "hybrid" | "lexical";
  /** The terms the store matched on, when the question was broadened. */
  matched_terms?: string;
  coverage: "canonical";
  store: "portable-memory";
  /** The instance owner the facts are recorded for, read from the store. */
  principal_id: string | null;
  audience: string;
  as_of: string;
  known_at?: string;
  assertions: MemoryContextAssertion[];
}

export const READ_CONTEXT_SQL =
  "select * from memory.read_authenticated_context($1, $2, $3, $4::timestamptz, $5::timestamptz, $6, $7, $8, $9, $10, $11::memory.fact_type_kind, $12, $13::integer)";

function textOrNull(value: unknown): string | null {
  return value == null ? null : String(value);
}

function isoOrNull(value: unknown): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function iso(value: unknown): string {
  const text = isoOrNull(value);
  if (text === null) throw new Error("memory row is missing a required timestamp");
  return text;
}

function dateOnly(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value);
}

export const READ_HYBRID_SQL =
  "select * from memory.read_authenticated_hybrid_context($1, $2, $3, $4, $5::uuid, null, $6::timestamptz, $7::timestamptz, $8, $9, $10, $11, $12, $13::memory.fact_type_kind, $14, $15::integer)";

export const REGISTER_MODEL_SQL = "select memory.register_embedding_model($1, $2, $3, $4, $5) as id";

/** A query embedding (pgvector text form), or null when no embedder answers. */
export type QueryEmbedder = (query: string) => Promise<{ vector: string; model: string } | null>;

/**
 * The embedder the CLI uses: a local Ollama with nomic-embed-text, at the URL
 * and model in the memory config. Off with MEMORY_SEMANTIC=off. Any failure is
 * null, so recall falls back to words.
 */
export function defaultQueryEmbedder(env: NodeJS.ProcessEnv = process.env, timeoutMs = 1500): QueryEmbedder {
  return async (query) => {
    if (env.MEMORY_SEMANTIC === "off") return null;
    let ollamaUrl: string | undefined;
    let model: string | undefined;
    try {
      const cfg = loadConfig(env);
      ollamaUrl = cfg.embed?.url || cfg.ollamaUrl;
      model = cfg.embedModel;
    } catch {
      // An unreadable config only costs the semantic half.
    }
    const vector = await embedQuery(query, { baseUrl: ollamaUrl, model, timeoutMs });
    return vector ? { vector, model: model || DEFAULT_EMBED_MODEL } : null;
  };
}

export interface MemoryContextDeps {
  /** Null or absent: words only. */
  embed?: QueryEmbedder | null;
}

export async function getMemoryContext(
  client: PortableMemoryQueryClient,
  identity: Pick<PortableMemoryConfig, "credential" | "audience">,
  input: MemoryContextInput,
  deps: MemoryContextDeps = {},
): Promise<MemoryContextResult> {
  const asOf = input.as_of ?? new Date().toISOString();
  const raw = input.query && input.query.length > 0 ? input.query : null;
  // The CLI's ranking: OR of the distinctive terms, unless the caller asked for every word.
  const words = raw && (input.match ?? "any") === "any" ? broaden(raw) : raw;
  const filters = [
    input.house ?? null,
    input.entity ?? null,
    input.entity_kind ?? null,
    input.client_scope ?? null,
    input.task_scope ?? null,
    input.fact_type ?? null,
    input.agent_id ?? null,
  ];

  let retrieval: "hybrid" | "lexical" = "lexical";
  let rows: Record<string, unknown>[];
  const embedded = raw && deps.embed ? await deps.embed(raw) : null;
  if (embedded) {
    retrieval = "hybrid";
    const model = await client.query(REGISTER_MODEL_SQL,
      [identity.credential, identity.audience, EMBED_PROVIDER, embedded.model, EMBED_DIMENSIONS]);
    const ranked = (await client.query(READ_HYBRID_SQL, [
      identity.credential, identity.audience, words, embedded.vector, String(model.rows[0]?.id),
      asOf, input.known_at ?? null, ...filters, input.limit,
    ])).rows;
    // The hybrid read returns a compact row; fill in the full record (dates,
    // status, source) from the lexical read wherever it found the same fact.
    const full = new Map<string, Record<string, unknown>>();
    if (words && ranked.length) {
      const lexical = await client.query(READ_CONTEXT_SQL, [
        identity.credential, identity.audience, words, asOf, input.known_at ?? null, ...filters, 100,
      ]);
      for (const r of lexical.rows) full.set(String(r.assertion_id), r);
    }
    rows = ranked.map((r) => {
      const f = full.get(String(r.assertion_id));
      return f ? { ...f, score: r.score } : r;
    });
  } else {
    rows = (await client.query(READ_CONTEXT_SQL, [
      identity.credential, identity.audience, words, asOf, input.known_at ?? null, ...filters, input.limit,
    ])).rows;
  }
  // Asked only after the credential has been verified by the read above.
  const principalId = await readOwnerPrincipal(client);

  return {
    mode: "normal",
    retrieval,
    ...(words && words !== raw ? { matched_terms: words } : {}),
    coverage: "canonical",
    store: "portable-memory",
    principal_id: principalId,
    audience: identity.audience,
    as_of: asOf,
    ...(input.known_at ? { known_at: input.known_at } : {}),
    assertions: rows.map((row) => ({
      assertion_id: String(row.assertion_id),
      content: String(row.content),
      event_date: dateOnly(row.event_date),
      effective_from: isoOrNull(row.effective_from),
      effective_to: isoOrNull(row.effective_to),
      recorded_at: iso(row.recorded_at),
      status: textOrNull(row.status),
      source: {
        kind: String(row.source_kind),
        ref: textOrNull(row.source_external_ref),
        recorded_at: isoOrNull(row.source_recorded_at),
        locator: textOrNull(row.source_locator),
      },
      classification: {
        house: textOrNull(row.house_slug),
        client_scope: textOrNull(row.client_scope),
        task_scope: textOrNull(row.task_scope),
        entity: textOrNull(row.entity_name),
        entity_kind: textOrNull(row.entity_kind),
        second_entity: textOrNull(row.second_entity_name),
        relation: textOrNull(row.relation),
        lifecycle: textOrNull(row.lifecycle),
        fact_type: String(row.fact_type),
        assertion_type: String(row.assertion_type),
        domain: String(row.domain),
        volatility: textOrNull(row.volatility),
        attestation: textOrNull(row.attestation),
        sensitivity: textOrNull(row.sensitivity),
        authority_rank: Number(row.authority_rank),
        confidence: Number(row.confidence),
        confirmations: row.confirmations == null ? null : Number(row.confirmations),
        last_confirmed: isoOrNull(row.last_confirmed),
        derived: Boolean(row.derived),
        canonical_ref: textOrNull(row.canonical_ref),
        agent_id: textOrNull(row.agent_id),
      },
      successor_assertion_id: textOrNull(row.successor_assertion_id),
      score: Number(row.score),
    })),
  };
}
