/**
 * Calls into the credential-bound gateway functions of the portable memory
 * schema (memory-schema/0003-0006). Nothing here reads a table
 * directly: the service login holds no table privileges, and a check that used
 * a privileged path could pass while the path agents actually use is broken.
 */
import type { Queryable } from "./db.js";

export interface Creds {
  credential: string;
  audience: string;
}

export interface RecallFilters {
  query?: string | null;
  asOf?: string | null;
  knownAt?: string | null;
  house?: string | null;
  entity?: string | null;
  entityKind?: string | null;
  clientScope?: string | null;
  taskScope?: string | null;
  factType?: string | null;
  limit: number;
}

export interface RecallRow {
  assertion_id: string;
  content: string;
  fact_type: string;
  assertion_type: string;
  recorded_at: Date | null;
  canonical_ref: string | null;
  house_slug: string | null;
  entity_name: string | null;
}

const READ_COLUMNS = "assertion_id, content, fact_type, assertion_type, recorded_at, canonical_ref, house_slug, entity_name";

export async function readContext(db: Queryable, creds: Creds, f: RecallFilters): Promise<RecallRow[]> {
  const res = await db.query(
    `select ${READ_COLUMNS}
       from memory.read_authenticated_context(
         $1, $2, $3, coalesce($4::timestamptz, now()), $5::timestamptz, $6, $7, $8, $9, $10, $11::memory.fact_type_kind, null, $12)`,
    [creds.credential, creds.audience, f.query ?? null, f.asOf ?? null, f.knownAt ?? null, f.house ?? null,
      f.entity ?? null, f.entityKind ?? null, f.clientScope ?? null, f.taskScope ?? null, f.factType ?? null, f.limit],
  );
  return res.rows as RecallRow[];
}

export async function registerEmbeddingModel(
  db: Queryable, creds: Creds, provider: string, model: string, dimensions: number,
): Promise<string> {
  const res = await db.query("select memory.register_embedding_model($1, $2, $3, $4, $5) as id",
    [creds.credential, creds.audience, provider, model, dimensions]);
  return String(res.rows[0].id);
}

export async function readHybrid(
  db: Queryable, creds: Creds, f: RecallFilters, embedding: string, modelId: string,
): Promise<RecallRow[]> {
  const res = await db.query(
    `select ${READ_COLUMNS}
       from memory.read_authenticated_hybrid_context(
         $1, $2, $3, $4, $5::uuid, null, coalesce($6::timestamptz, now()), $7::timestamptz, $8, $9, $10, $11, $12,
         $13::memory.fact_type_kind, null, $14)`,
    [creds.credential, creds.audience, f.query ?? null, embedding, modelId, f.asOf ?? null, f.knownAt ?? null,
      f.house ?? null, f.entity ?? null, f.entityKind ?? null, f.clientScope ?? null, f.taskScope ?? null,
      f.factType ?? null, f.limit],
  );
  return res.rows as RecallRow[];
}

/** Every SQL parameter of a write except the credential, decided once. */
export interface WriteRequest {
  source_kind: string;
  source_ref: string;
  recorded_at: string;
  digest_hex: string;
  locator: string;
  house: string | null;
  client_scope: string | null;
  task_scope: string | null;
  content: string;
  event_date: string;
  effective_from: string;
  entity: string | null;
  entity_kind: string | null;
  relation: string | null;
  lifecycle: string;
  fact_type: string;
  assertion_type: string;
  domain: string;
  volatility: string;
  sensitivity: string;
  canonical_ref: string;
  idem: string;
  trace: string;
  supersedes: string | null;
  supersede_reason: string | null;
}

export interface WriteResult {
  assertion_id: string;
  receipt_id: string | null;
  created: boolean;
  superseded_assertion_id: string | null;
}

export async function recordMemory(db: Queryable, creds: Creds, r: WriteRequest): Promise<WriteResult> {
  const res = await db.query(
    `select assertion_id, receipt_id, created, superseded_assertion_id
       from memory.record_authenticated_memory(
         $1, $2, $3::memory.source_kind, $4, $5::timestamptz, decode($6, 'hex'), $7,
         $8, $9, $10,
         $11, $12::date, $13::timestamptz, null,
         $14, $15, null, null, $16::memory.relation_kind,
         $17::memory.lifecycle_kind, $18::memory.fact_type_kind, $19::memory.assertion_type_kind, $20::memory.domain_kind,
         $21::memory.volatility_kind, $22::memory.sensitivity_kind,
         $23, $24, $25,
         $26::uuid, $27, null)`,
    [creds.credential, creds.audience, r.source_kind, r.source_ref, r.recorded_at, r.digest_hex, r.locator,
      r.house, r.client_scope, r.task_scope,
      r.content, r.event_date, r.effective_from,
      r.entity, r.entity_kind, r.relation,
      r.lifecycle, r.fact_type, r.assertion_type, r.domain,
      r.volatility, r.sensitivity,
      r.canonical_ref, r.idem, r.trace,
      r.supersedes, r.supersede_reason],
  );
  const row = res.rows[0];
  return {
    assertion_id: String(row.assertion_id),
    receipt_id: row.receipt_id ? String(row.receipt_id) : null,
    created: Boolean(row.created),
    superseded_assertion_id: row.superseded_assertion_id ? String(row.superseded_assertion_id) : null,
  };
}

export async function ownerPrincipal(db: Queryable): Promise<string | null> {
  const res = await db.query("select memory.owner_principal() as owner");
  return res.rows[0]?.owner ?? null;
}

/**
 * Ask the database whether a house slug and entity name exist, through the
 * gateway's own resolver: the read path raises "Unknown house", "Unknown
 * entity" or "ambiguous; supply entity_kind" exactly as the write path would.
 * Returns null when they resolve, or the store's message when they do not.
 * A transport failure is rethrown so the caller can decide to queue.
 */
export async function validateScope(
  db: Queryable, creds: Creds, house: string | null, entity: string | null, entityKind: string | null,
): Promise<string | null> {
  if (!house && !entity) return null;
  try {
    await readContext(db, creds, { house, entity, entityKind, limit: 1 });
    return null;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "22023") return (err as Error).message;
    throw err;
  }
}

export interface Catalog {
  /** The owner's principal id. */
  owner: string | null;
  /** The owner's display name, when the store reports one. */
  ownerDisplayName?: string | null;
  houses: string[];
  entities: string[];
  /** "database" when read live, "cache" when served from the last good read. */
  source: "database" | "cache" | "config";
  /**
   * True when the store listed the names itself (0010's catalog read): every
   * house and entity this binding may read, and nothing else. Config additions
   * and the `unassigned` default are then left out, so a client-scoped binding
   * is never shown a house it cannot use.
   */
  exact?: boolean;
}

interface CatalogJson {
  owner?: { principal_id?: string | null; display_name?: string | null } | null;
  houses?: { slug: string }[];
  entities?: { canonical_name: string }[];
}

/** Postgres "undefined_function": the store predates the catalog read (0010). */
const UNDEFINED_FUNCTION = "42883";

/**
 * The houses and entities this binding can see, for the banner and for
 * readable refusals.
 *
 * A store with memory-schema 0010 answers through
 * memory.read_authenticated_catalog, which lists every house and entity the
 * binding's read grants cover, facts or not, plus the owner's display name.
 * A store without it gets the older inference: the names found in what this
 * binding's reads return (a walk of up to `pages` pages of 100). Either way a
 * client-scoped binding is only shown names it may read, and the write path
 * still validates any name against the database itself.
 */
export async function loadCatalog(db: Queryable, creds: Creds, pages = 5): Promise<Catalog> {
  let raw: CatalogJson | null = null;
  try {
    const res = await db.query("select memory.read_authenticated_catalog($1, $2) as catalog",
      [creds.credential, creds.audience]);
    raw = (res.rows[0]?.catalog ?? null) as CatalogJson | null;
  } catch (err) {
    if ((err as { code?: string }).code !== UNDEFINED_FUNCTION) throw err;
  }
  if (raw) {
    const houses = new Set<string>();
    for (const h of raw.houses ?? []) houses.add(h.slug);
    const entities = new Set<string>((raw.entities ?? []).map((e) => e.canonical_name));
    return {
      owner: raw.owner?.principal_id ?? null,
      ownerDisplayName: raw.owner?.display_name ?? null,
      houses: [...houses].sort(),
      entities: [...entities].sort(),
      source: "database",
      exact: true,
    };
  }
  return inferCatalog(db, creds, pages);
}

/** The pre-0010 fallback: names taken from the facts this binding can read. */
async function inferCatalog(db: Queryable, creds: Creds, pages: number): Promise<Catalog> {
  const owner = await ownerPrincipal(db).catch(() => null);
  const houses = new Set<string>(["unassigned"]);
  const entities = new Set<string>();
  let knownAt: string | null = null;
  const seen = new Set<string>();
  for (let page = 0; page < pages; page++) {
    const rows = await readContext(db, creds, { knownAt, limit: 100 });
    const before = seen.size;
    let oldest: Date | null = null;
    for (const row of rows) {
      seen.add(row.assertion_id);
      if (row.house_slug) houses.add(row.house_slug);
      if (row.entity_name) entities.add(row.entity_name);
      if (row.recorded_at && (!oldest || row.recorded_at < oldest)) oldest = row.recorded_at;
    }
    if (rows.length < 100 || seen.size === before || !oldest) break;
    knownAt = oldest.toISOString();
  }
  return { owner, houses: [...houses].sort(), entities: [...entities].sort(), source: "database" };
}

export interface HistoryRow {
  assertion_id: string;
  content: string;
  event_date: Date | string | null;
  effective_from: Date | null;
  effective_to: Date | null;
  recorded_at: Date | null;
  status: string;
  house_slug: string | null;
  entity_name: string | null;
  fact_type: string;
  assertion_type: string;
  canonical_ref: string | null;
  superseded_by: string | null;
  superseded_at: Date | null;
  supersede_reason: string | null;
  is_current: boolean;
}

/**
 * One fact's supersession chain through memory.read_authenticated_history
 * (memory-schema 0011): from an assertion id or a canonical ref, oldest first,
 * with the reason for each change. Scoped by the binding's read grants.
 */
export async function readHistory(db: Queryable, creds: Creds, start: { id?: string | null; ref?: string | null }, limit = 50): Promise<HistoryRow[]> {
  const res = await db.query(
    `select assertion_id, content, event_date, effective_from, effective_to, recorded_at, status, house_slug, entity_name,
            fact_type, assertion_type, canonical_ref, superseded_by, superseded_at, supersede_reason, is_current
       from memory.read_authenticated_history($1, $2, $3::uuid, $4, $5)`,
    [creds.credential, creds.audience, start.id ?? null, start.ref ?? null, limit],
  );
  return res.rows as HistoryRow[];
}
