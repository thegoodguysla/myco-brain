/**
 * brain_memory_write: governed write to the portable memory store.
 *
 * Identity and scope come from the server's own gateway credential. Houses
 * and entities are addressed by slug and canonical name, and the database
 * checks the binding's write grants before anything is stored. The raw source
 * body is never persisted: its SHA-256 digest binds the assertion to its
 * source receipt, and an optional locator says where the body lives.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  readOwnerPrincipal,
  type PortableMemoryConfig,
  type PortableMemoryQueryClient,
} from "../portable-memory-db.js";
import {
  IsoTimestamp,
  MEMORY_ASSERTION_TYPES,
  MEMORY_DOMAINS,
  MEMORY_LIFECYCLES,
  MEMORY_RELATIONS,
  MEMORY_SENSITIVITIES,
  MEMORY_VOLATILITIES,
  MEMORY_WRITABLE_FACT_TYPES,
  MemorySlug,
  MemorySourceKind,
} from "../portable-memory-contract.js";
import { sanitize } from "../sanitize.js";
import { chooseSensitivity, type Sensitivity } from "../memory-cli/sensitivity.js";

const Key = z.string().trim().min(8).max(200);

export const MemoryWriteInput = z.object({
  content: z.string().trim().min(1).max(10_000),
  source: z.object({
    kind: MemorySourceKind,
    ref: z.string().trim().min(1).max(2_000),
    recorded_at: IsoTimestamp,
    locator: z.string().trim().min(1).max(2_000).optional(),
    /** Hex SHA-256 of the source body. Defaults to the digest of raw_payload. */
    content_sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  }),
  event_date: z.string().date(),
  effective_from: IsoTimestamp,
  effective_to: IsoTimestamp.optional(),
  classification: z.object({
    house: MemorySlug.optional(),
    client_scope: z.string().trim().min(1).max(200).optional(),
    task_scope: z.string().trim().min(1).max(200).optional(),
    entity: z.string().trim().min(1).max(200).optional(),
    entity_kind: MemorySlug.optional(),
    second_entity: z.string().trim().min(1).max(200).optional(),
    second_entity_kind: MemorySlug.optional(),
    relation: z.enum(MEMORY_RELATIONS).optional(),
    lifecycle: z.enum(MEMORY_LIFECYCLES),
    fact_type: z.enum(MEMORY_WRITABLE_FACT_TYPES),
    assertion_type: z.enum(MEMORY_ASSERTION_TYPES),
    domain: z.enum(MEMORY_DOMAINS),
    volatility: z.enum(MEMORY_VOLATILITIES),
    /** Unset: chosen per fact by effectiveSensitivity. */
    sensitivity: z.enum(MEMORY_SENSITIVITIES).optional(),
    /** The agent flags money or a private matter; makes an unset sensitivity `internal`. */
    sensitive: z.boolean().optional(),
    canonical_ref: z.string().trim().min(1).max(2_000).optional(),
    // Accepted so older callers keep working, and ignored: the gateway assigns
    // status, attestation, authority_rank, confidence, confirmations and
    // derived itself.
    status: z.string().optional(),
    attestation: z.string().optional(),
    authority_rank: z.number().optional(),
    confidence: z.number().optional(),
    confirmations: z.number().optional(),
    derived: z.boolean().optional(),
  }),
  idempotency_key: Key,
  trace_id: Key,
  span_id: z.string().trim().min(1).max(200).optional(),
  /** The SOURCE body, identical for every fact taken from that source. Digested, never stored. */
  raw_payload: z.record(z.unknown()).optional(),
  /** Accepted for compatibility; the memory ledger has no free-form metadata. */
  metadata: z.record(z.unknown()).optional(),
  supersedes: z.string().uuid().optional(),
  supersede_reason: z.string().trim().min(1).max(2_000).optional(),
}).superRefine((value, ctx) => {
  if (value.effective_to && new Date(value.effective_to) <= new Date(value.effective_from)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["effective_to"], message: "effective_to must be later than effective_from" });
  }
  const hasPayload = Boolean(value.raw_payload && Object.keys(value.raw_payload).length > 0);
  if (hasPayload === Boolean(value.source.content_sha256)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["raw_payload"], message: "supply exactly one of a non-empty raw_payload (the source body) or source.content_sha256" });
  }
  if (value.classification.derived) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["classification", "derived"], message: "derived records come from the reviewed consolidation path, not from an agent write" });
  }
  if ((value.classification.fact_type === "relationship") !== Boolean(value.classification.second_entity)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["classification", "second_entity"], message: "relationship facts require second_entity and other facts must not supply it" });
  }
  if ((value.classification.fact_type === "lesson") !== (value.classification.assertion_type === "lesson")) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["classification", "assertion_type"], message: "lesson facts must use assertion_type lesson" });
  }
  if (value.supersedes && !value.supersede_reason) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["supersede_reason"], message: "supersede_reason is required when supersedes is set" });
  }
});

export type MemoryWriteInput = z.infer<typeof MemoryWriteInput>;

/**
 * The sensitivity a write is recorded with. An explicit `sensitivity` wins.
 * Otherwise the rule `mycobrain-memory write` and the harvester use: money
 * (domain revenue, assertion type price, fact type pricing_outcome), private
 * matters (domain personal) and anything flagged `sensitive` are `internal`;
 * everything else is `normal`, so a client's own scoped agent can read it.
 */
export function effectiveSensitivity(c: MemoryWriteInput["classification"]): Sensitivity {
  return c.sensitivity ?? chooseSensitivity({
    domain: c.domain, assertionType: c.assertion_type, factType: c.fact_type, flagged: c.sensitive === true,
  });
}

export interface MemoryWriteResult {
  store: "portable-memory";
  assertion_id: string;
  receipt_id: string;
  created: boolean;
  /** The instance owner the fact is recorded for, read from the store. */
  principal_id: string | null;
  audience: string;
  superseded_assertion_id: string | null;
}

export const RECORD_MEMORY_SQL =
  "select * from memory.record_authenticated_memory(" +
  "$1, $2, $3::memory.source_kind, $4, $5::timestamptz, $6::bytea, $7, $8, $9, $10, $11, $12::date, " +
  "$13::timestamptz, $14::timestamptz, $15, $16, $17, $18, $19::memory.relation_kind, $20::memory.lifecycle_kind, " +
  "$21::memory.fact_type_kind, $22::memory.assertion_type_kind, $23::memory.domain_kind, $24::memory.volatility_kind, " +
  "$25::memory.sensitivity_kind, $26, $27, $28, $29::uuid, $30, $31)";

/** Deterministic JSON: object keys sorted recursively, so equal payloads digest equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function sourceDigest(input: Pick<MemoryWriteInput, "source" | "raw_payload">): Buffer {
  if (input.source.content_sha256) return Buffer.from(input.source.content_sha256, "hex");
  if (!input.raw_payload || Object.keys(input.raw_payload).length === 0) {
    throw new Error("a source body (raw_payload) or source.content_sha256 is required to bind the fact to its source");
  }
  return createHash("sha256").update(canonicalJson(input.raw_payload)).digest();
}

export async function writeMemory(
  client: PortableMemoryQueryClient,
  identity: Pick<PortableMemoryConfig, "credential" | "audience">,
  input: MemoryWriteInput,
): Promise<MemoryWriteResult> {
  const c = input.classification;
  const result = await client.query(RECORD_MEMORY_SQL, [
    identity.credential,
    identity.audience,
    input.source.kind,
    input.source.ref,
    input.source.recorded_at,
    sourceDigest(input),
    input.source.locator ?? null,
    c.house ?? null,
    c.client_scope ?? null,
    c.task_scope ?? null,
    // Injected [memory:...], [[ref:...]] and comment markers never enter the
    // ledger, the same guard brain_save_memory and brain_ingest apply.
    sanitize(input.content),
    input.event_date,
    input.effective_from,
    input.effective_to ?? null,
    c.entity ?? null,
    c.entity_kind ?? null,
    c.second_entity ?? null,
    c.second_entity_kind ?? null,
    c.relation ?? null,
    c.lifecycle,
    c.fact_type,
    c.assertion_type,
    c.domain,
    c.volatility,
    effectiveSensitivity(c),
    c.canonical_ref ?? null,
    input.idempotency_key,
    input.trace_id,
    input.supersedes ?? null,
    input.supersede_reason ? sanitize(input.supersede_reason) : null,
    input.span_id ?? null,
  ]);
  const row = result.rows[0];
  if (!row) throw new Error("memory write returned no row");
  const principalId = await readOwnerPrincipal(client);
  return {
    store: "portable-memory",
    assertion_id: String(row.assertion_id),
    receipt_id: String(row.receipt_id),
    created: Boolean(row.created),
    principal_id: principalId,
    audience: identity.audience,
    superseded_assertion_id: row.superseded_assertion_id == null ? null : String(row.superseded_assertion_id),
  };
}
