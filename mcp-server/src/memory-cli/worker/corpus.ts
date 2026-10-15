/**
 * Reading the store the way an agent does, for the jobs that need more than a
 * page of it: the harvester's catalog and the Dream sweep.
 *
 * Everything goes through `memory.read_authenticated_context`, so the
 * binding's grants apply here exactly as they do to an agent. A background job
 * that could see facts its agents cannot would propose merges nobody can audit.
 *
 * The read path returns at most 100 rows, ordered by rank, so a full walk is
 * done in slices: every house, every fact type, and within a slice by stepping
 * `known_at` backwards. `known_at` is a historical snapshot and can return rows
 * that have since been superseded, so a row is kept only if its live status is
 * still current. A slice that stays full after stepping is reported as
 * truncated rather than silently treated as complete.
 */
import type { Queryable } from "../db.js";
import type { Creds } from "../gateway.js";

export interface AtomRow {
  assertion_id: string;
  content: string;
  event_date: string | null;
  recorded_at: Date;
  status: string;
  effective_to: Date | null;
  successor_assertion_id: string | null;
  house_slug: string | null;
  entity_name: string | null;
  entity_kind: string | null;
  client_scope: string | null;
  task_scope: string | null;
  relation: string | null;
  lifecycle: string | null;
  fact_type: string;
  assertion_type: string;
  domain: string;
  volatility: string;
  sensitivity: string;
  attestation: string;
  authority_rank: number;
  confidence: number;
  confirmations: number;
  last_confirmed: Date | null;
  derived: boolean;
  canonical_ref: string | null;
  source_kind: string | null;
}

const COLUMNS = `assertion_id::text, content, event_date::text, recorded_at, status::text, effective_to,
  successor_assertion_id::text, house_slug, entity_name, entity_kind, client_scope, task_scope, relation::text,
  lifecycle::text, fact_type::text, assertion_type::text, domain::text, volatility::text, sensitivity::text,
  attestation::text, authority_rank, confidence::float8 as confidence, confirmations, last_confirmed, derived, canonical_ref,
  source_kind::text`;

export interface SliceFilter {
  house?: string | null;
  entity?: string | null;
  entityKind?: string | null;
  factType?: string | null;
  knownAt?: string | null;
}

export async function readSlice(db: Queryable, creds: Creds, f: SliceFilter, limit = 100): Promise<AtomRow[]> {
  const res = await db.query(
    `select ${COLUMNS}
       from memory.read_authenticated_context(
         $1, $2, null, now(), $3::timestamptz, $4, $5, $6, null, null, $7::memory.fact_type_kind, null, $8)`,
    [creds.credential, creds.audience, f.knownAt ?? null, f.house ?? null, f.entity ?? null, f.entityKind ?? null,
      f.factType ?? null, limit],
  );
  return (res.rows as AtomRow[]).map((r) => ({ ...r, confidence: Number(r.confidence), authority_rank: Number(r.authority_rank) }));
}

/** Current, as of now: active, open-ended, and not superseded. */
export function isCurrent(row: AtomRow, now = new Date()): boolean {
  if (row.status !== "active") return false;
  if (row.effective_to && row.effective_to <= now) return false;
  return !row.successor_assertion_id;
}

export interface WalkResult {
  rows: AtomRow[];
  truncatedSlices: number;
  reads: number;
}

/** Every row of one slice that this binding can read, as far as paging allows. */
async function walkSlice(db: Queryable, creds: Creds, f: SliceFilter, seen: Map<string, AtomRow>, maxPages: number):
  Promise<{ truncated: boolean; reads: number }> {
  let knownAt: string | null = null;
  let reads = 0;
  for (let page = 0; page < maxPages; page++) {
    const rows = await readSlice(db, creds, { ...f, knownAt });
    reads++;
    let fresh = 0;
    let oldest: Date | null = null;
    for (const row of rows) {
      if (!seen.has(row.assertion_id)) {
        fresh++;
        seen.set(row.assertion_id, row);
      }
      if (!oldest || row.recorded_at < oldest) oldest = row.recorded_at;
    }
    if (rows.length < 100) return { truncated: false, reads };
    if (!oldest || (page > 0 && fresh === 0)) return { truncated: true, reads };
    // Step just before the oldest row, so a slice with many rows recorded in
    // the same instant cannot loop on itself.
    knownAt = new Date(oldest.getTime() - 1).toISOString();
  }
  return { truncated: true, reads };
}

export const FACT_TYPES = ["assertion", "entity_record", "relationship", "lesson", "dossier", "pattern", "pricing_outcome"] as const;

/**
 * The current atoms this binding can read, across `houses` (plus rows with no
 * house) and every fact type. Derived rows are included; callers filter them.
 */
export async function walkCorpus(db: Queryable, creds: Creds, houses: string[], opts: { maxPagesPerSlice?: number } = {}):
  Promise<WalkResult> {
  const seen = new Map<string, AtomRow>();
  let truncatedSlices = 0;
  let reads = 0;
  const maxPages = opts.maxPagesPerSlice ?? 20;
  // One cheap read first: most stores fit in it, and then no slicing is needed.
  const first = await walkSlice(db, creds, {}, seen, 1);
  reads += first.reads;
  if (seen.size >= 100) {
    // By fact type alone first (this is the only slice that reaches rows filed
    // under no house), then by house and fact type.
    for (const factType of FACT_TYPES) {
      const r = await walkSlice(db, creds, { factType }, seen, maxPages);
      reads += r.reads;
    }
    for (const house of houses) {
      for (const factType of FACT_TYPES) {
        const r = await walkSlice(db, creds, { house, factType }, seen, maxPages);
        reads += r.reads;
        if (r.truncated) truncatedSlices++;
      }
    }
  }
  const now = new Date();
  return { rows: [...seen.values()].filter((r) => isCurrent(r, now)), truncatedSlices, reads };
}

/**
 * Where each entity is filed: the one house its facts live in, when there is
 * exactly one. The gateway refuses an entity fact filed in a different house
 * from the entity's placement, so a harvested fact takes the house from here.
 */
export function placements(rows: Pick<AtomRow, "entity_name" | "house_slug">[]): Map<string, string> {
  const seen = new Map<string, Set<string>>();
  for (const r of rows) {
    if (!r.entity_name || !r.house_slug) continue;
    const set = seen.get(r.entity_name) ?? new Set<string>();
    set.add(r.house_slug);
    seen.set(r.entity_name, set);
  }
  const out = new Map<string, string>();
  for (const [entity, set] of seen) if (set.size === 1) out.set(entity, [...set][0]);
  return out;
}
