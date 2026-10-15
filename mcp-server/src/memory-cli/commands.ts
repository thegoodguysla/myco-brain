/**
 * The command-line verbs: recall, write, dossier, health, outbox, config.
 */
import crypto from "node:crypto";
import {
  bindingDefaults, configPath, loadConfig, redactUrl, resolveBinding, saveConfig, stateDir,
  type MemoryConfig,
} from "./config.js";
import {
  cachedCatalog, connect, EXIT, liveCatalog, MemoryUnavailable, resolveSession, type Io, type Session,
} from "./context.js";
import { isTransportError, redactError, type DbHandle } from "./db.js";
import { EMBED_DIMENSIONS, EMBED_PROVIDER, DEFAULT_EMBED_MODEL, embedQuery } from "./embed.js";
import {
  readContext, readHistory, readHybrid, recordMemory, registerEmbeddingModel, validateScope,
  type Catalog, type Creds, type HistoryRow, type RecallFilters, type RecallRow, type WriteRequest,
} from "./gateway.js";
import { intFlag, parseArgs, UsageError, type ParsedArgs } from "./args.js";
import { newOwner, Outbox, OutboxUnavailable, type OutboxOp } from "./outbox.js";
import { broaden, entityIn } from "./query.js";
import { clip, DEFAULT_HEADING, renderRecall } from "./render.js";
import { chooseSensitivity } from "./sensitivity.js";
import { workerStatus } from "./worker/worker.js";

// Values the schema's enums accept. Checked here so a bad flag fails with a
// readable message instead of a Postgres type error. These are the schema's
// generic vocabulary, not any one business's.
export const WRITABLE_FACT_TYPES = ["assertion", "entity_record", "lesson"] as const;
export const READABLE_FACT_TYPES = ["assertion", "entity_record", "relationship", "lesson", "dossier", "pattern", "pricing_outcome"] as const;
export const ASSERTION_TYPES = ["price", "commitment", "decision", "state", "attribute", "event", "preference", "lesson"] as const;
export const DOMAINS = ["revenue", "delivery", "positioning", "systems", "relationship", "personal"] as const;
export const RELATIONS = ["client", "prospect", "partner", "internal", "vendor"] as const;
export const LIFECYCLES = ["prospect", "active", "phasing_out", "phased_out", "dormant"] as const;
export const VOLATILITIES = ["static", "slow", "deal_clock", "perishable"] as const;
export const SENSITIVITIES = ["normal", "internal"] as const;

function oneOf(name: string, value: string | undefined, allowed: readonly string[]): string | undefined {
  if (value === undefined) return undefined;
  if (!allowed.includes(value)) throw new UsageError(`--${name} must be one of: ${allowed.join(", ")}`);
  return value;
}

function isoTimestamp(name: string, value: string | undefined): string | null {
  if (value === undefined) return null;
  if (Number.isNaN(Date.parse(value))) throw new UsageError(`--${name} must be an ISO timestamp`);
  return value;
}

const AS = ["as"];

// ── recall ─────────────────────────────────────────────────────────────────

export interface RecallOptions {
  filters: RecallFilters;
  rawQuery: string | null;
  semantic: boolean;
  embedTimeoutMs: number;
}

/** Hybrid (meaning or words) when an embedder answers, lexical otherwise. */
export async function runRecall(io: Io, s: Session, db: DbHandle, o: RecallOptions): Promise<{ rows: RecallRow[]; mode: "hybrid" | "lexical" }> {
  if (o.semantic && o.rawQuery) {
    const vector = await embedQuery(o.rawQuery, {
      baseUrl: s.cfg.ollamaUrl, model: s.cfg.embedModel, timeoutMs: o.embedTimeoutMs, fetchImpl: io.fetchImpl,
    });
    if (vector) {
      const modelId = await registerEmbeddingModel(db, s.creds, EMBED_PROVIDER, s.cfg.embedModel || DEFAULT_EMBED_MODEL, EMBED_DIMENSIONS);
      return { rows: await readHybrid(db, s.creds, o.filters, vector, modelId), mode: "hybrid" };
    }
  }
  return { rows: await readContext(db, s.creds, o.filters), mode: "lexical" };
}

export async function cmdRecall(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, {
    values: [...AS, "query", "limit", "house", "entity", "entity-kind", "fact-type", "width", "heading", "format",
      "as-of", "known-at", "client-scope", "task-scope", "match"],
    switches: ["no-semantic"],
    aliases: { q: "query", n: "limit" },
  });
  const rawQuery = a.flags.query ?? null;
  const match = oneOf("match", a.flags.match, ["any", "all"]) ?? "any";
  const format = oneOf("format", a.flags.format, ["text", "json"]) ?? "text";
  const filters: RecallFilters = {
    query: rawQuery && match === "any" ? broaden(rawQuery) : rawQuery,
    house: a.flags.house ?? null,
    entity: a.flags.entity ?? null,
    entityKind: a.flags["entity-kind"] ?? null,
    factType: oneOf("fact-type", a.flags["fact-type"], READABLE_FACT_TYPES) ?? null,
    asOf: isoTimestamp("as-of", a.flags["as-of"]),
    knownAt: isoTimestamp("known-at", a.flags["known-at"]),
    clientScope: a.flags["client-scope"] ?? null,
    taskScope: a.flags["task-scope"] ?? null,
    limit: intFlag(a, "limit", 12, 1, 100),
  };
  const width = intFlag(a, "width", 400, 20, 5000);
  const s = resolveSession(io, a.flags.as);
  const db = await connect(io, s, "cli");
  try {
    const { rows, mode } = await runRecall(io, s, db, {
      filters, rawQuery, semantic: !a.switches.has("no-semantic"), embedTimeoutMs: 3000,
    });
    if (format === "json") {
      io.out(JSON.stringify({
        mode,
        results: rows.map((r) => ({
          assertion_id: r.assertion_id, content: r.content, fact_type: r.fact_type, assertion_type: r.assertion_type,
          house: r.house_slug, entity: r.entity_name,
          recorded_at: r.recorded_at ? r.recorded_at.toISOString() : null, ref: r.canonical_ref,
        })),
      }, null, 2));
    } else {
      const text = renderRecall(rows, { heading: a.flags.heading ?? DEFAULT_HEADING, width, query: rawQuery });
      if (text) io.out(text);
    }
    return EXIT.OK;
  } finally {
    await db.close();
  }
}

// ── history ────────────────────────────────────────────────────────────────

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A calendar date. node-postgres turns a `date` column into local midnight, so
 * the local calendar fields are the stored date; toISOString() would move it a
 * day back anywhere east of UTC.
 */
export function day(v: Date | string | null): string {
  if (!v) return "?";
  if (!(v instanceof Date)) return String(v).slice(0, 10);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${v.getFullYear()}-${pad(v.getMonth() + 1)}-${pad(v.getDate())}`;
}

/**
 * A moment in the reader's local time, with its UTC offset:
 * "2026-10-14 19:42 -07:00". A change made on a Pacific evening reads as that
 * evening, not as the next UTC day. `--format json` keeps UTC.
 */
export function localStamp(v: Date | string | null): string {
  if (!v) return "?";
  const d = v instanceof Date ? v : new Date(v);
  if (Number.isNaN(d.getTime())) return String(v);
  const pad = (n: number) => String(n).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? "+" : "-";
  const abs = Math.abs(off);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} `
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

/** The chain as text: oldest first, each change with its date and reason. */
export function renderHistory(start: string, rows: HistoryRow[], width = 400): string {
  if (!rows.length) return "";
  const lines = [`History of ${start} (${rows.length} fact${rows.length === 1 ? "" : "s"}, oldest first)`, ""];
  for (const r of rows) {
    const state = r.is_current ? "current"
      : r.superseded_at
        ? `superseded ${localStamp(r.superseded_at)}${r.superseded_by ? ` by ${r.superseded_by.slice(0, 8)}` : ""}${r.supersede_reason ? `: ${JSON.stringify(r.supersede_reason)}` : ""}`
        : r.status;
    lines.push(`${day(r.event_date)}  ${state}`);
    lines.push(`  ${clip(r.content, width)}`);
    const where = [r.house_slug ? `house ${r.house_slug}` : null, r.entity_name ? `entity ${r.entity_name}` : null, r.canonical_ref ? `ref ${r.canonical_ref}` : null]
      .filter(Boolean).join(", ");
    lines.push(`  [${r.assertion_id}]${where ? ` ${where}` : ""}`, "");
  }
  return lines.join("\n").trimEnd();
}

/** `mycobrain-memory history <assertion-id|ref>`: what a fact replaced, and why. */
export async function cmdHistory(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: [...AS, "format", "limit", "width"], aliases: { n: "limit" } });
  const start = a.positionals.join(" ").trim();
  if (!start) throw new UsageError("history needs an assertion id or a --ref slug, e.g. `history riverside-plaza-tree`");
  const format = oneOf("format", a.flags.format, ["text", "json"]) ?? "text";
  const s = resolveSession(io, a.flags.as);
  const db = await connect(io, s, "cli");
  try {
    let rows: HistoryRow[];
    try {
      rows = await readHistory(db, s.creds, UUID.test(start) ? { id: start } : { ref: start }, intFlag(a, "limit", 50, 1, 200));
    } catch (err) {
      if ((err as { code?: string }).code === "42883") {
        io.err("mycobrain-memory: this store predates the history read (memory-schema 0011). Run `mycobrain-memory init` again (or `mycobrain-setup memory`) to bring it up to date.");
        return EXIT.FAIL;
      }
      throw err;
    }
    if (format === "json") {
      io.out(JSON.stringify(rows.map((r) => ({
        ...r,
        event_date: r.event_date ? day(r.event_date) : null,
        effective_from: r.effective_from?.toISOString?.() ?? r.effective_from,
        effective_to: r.effective_to?.toISOString?.() ?? r.effective_to,
        recorded_at: r.recorded_at?.toISOString?.() ?? r.recorded_at,
        superseded_at: r.superseded_at?.toISOString?.() ?? r.superseded_at,
      })), null, 2));
      return EXIT.OK;
    }
    if (!rows.length) {
      io.err(`mycobrain-memory: no fact ${UUID.test(start) ? "with id" : "with ref"} ${start} that binding ${s.binding.binding} can read`);
      return EXIT.FAIL;
    }
    io.out(renderHistory(start, rows, intFlag(a, "width", 400, 20, 5000)));
    return EXIT.OK;
  } finally {
    await db.close();
  }
}

// ── write ──────────────────────────────────────────────────────────────────

export interface WriteInput {
  text: string;
  binding: string;
  ref?: string;
  factType: string;
  assertionType: string;
  domain: string;
  sourceKind: string;
  locator?: string;
  trace?: string;
  supersedes?: string;
  supersedeReason: string;
  house?: string;
  primaryHouse?: string;
  entity?: string;
  entityKind?: string;
  relation?: string;
  lifecycle?: string;
  volatility: string;
  sensitivity: string;
  eventDate?: string;
  clientScope?: string;
  taskScope?: string;
}

/**
 * Never guess a house on a business fact. A lesson is about the owner's own
 * work, so it belongs to the owner's house when the config names one.
 * Everything else names a client, prospect or partner, and an unknown house is
 * written `unassigned` rather than assumed.
 */
export function defaultHouse(factType: string, primaryHouse?: string): string | null {
  if (factType === "lesson") return primaryHouse ?? null;
  return "unassigned";
}

export function buildWriteRequest(w: WriteInput, now: Date): WriteRequest {
  const text = w.text.trim();
  if (!text) throw new UsageError("refusing to write empty content");
  if (w.entity && !w.house) {
    throw new UsageError("--entity requires --house (the store rejects a house that conflicts with the entity's placement)");
  }
  if (w.factType === "lesson" && w.assertionType !== "lesson") {
    throw new UsageError("a lesson must use --assertion-type lesson (or pick another --fact-type)");
  }
  if (w.factType !== "lesson" && w.assertionType === "lesson") {
    throw new UsageError(`--fact-type ${w.factType} needs an --assertion-type other than lesson`);
  }
  if (w.supersedes && !/^[0-9a-f-]{36}$/i.test(w.supersedes)) throw new UsageError("--supersedes must be an assertion id (uuid)");
  let eventDate: string;
  if (w.eventDate) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(w.eventDate) || Number.isNaN(Date.parse(`${w.eventDate}T00:00:00Z`))) {
      throw new UsageError(`--event-date must be YYYY-MM-DD, got ${JSON.stringify(w.eventDate)}`);
    }
    eventDate = w.eventDate;
  } else {
    eventDate = now.toISOString().slice(0, 10);
  }
  const digest = crypto.createHash("sha256").update(text, "utf8").digest("hex");
  const ref = w.ref || `mycobrain-memory/${w.binding}/${digest.slice(0, 12)}`;
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  return {
    source_kind: w.sourceKind,
    source_ref: `${ref}#${digest.slice(0, 16)}`,
    recorded_at: now.toISOString(),
    digest_hex: digest,
    locator: w.locator || w.binding,
    house: w.house ?? defaultHouse(w.factType, w.primaryHouse),
    client_scope: w.clientScope ?? null,
    task_scope: w.taskScope ?? null,
    content: text,
    event_date: eventDate,
    // When the fact happened, not when we heard about it.
    effective_from: w.eventDate ? `${eventDate}T00:00:00.000Z` : now.toISOString(),
    entity: w.entity ?? null,
    entity_kind: w.entityKind ?? null,
    // internal only when the fact names no organization; calling a client
    // fact internal would be a false claim about who it is about.
    relation: w.relation ?? (w.entity ? null : "internal"),
    lifecycle: w.lifecycle ?? "active",
    fact_type: w.factType,
    assertion_type: w.assertionType,
    domain: w.domain,
    volatility: w.volatility,
    sensitivity: w.sensitivity,
    canonical_ref: ref,
    idem: `mycobrain-memory:${digest}`,
    trace: w.trace || `mycobrain-memory-${stamp}`,
    supersedes: w.supersedes ?? null,
    supersede_reason: w.supersedes ? w.supersedeReason : null,
  };
}

function knownList(cat: Catalog): string {
  const parts = [`known houses: ${cat.houses.join(", ")}`];
  parts.push(cat.entities.length ? `known entities: ${cat.entities.join(", ")}` : "no entities known yet");
  return parts.join("; ");
}

export async function cmdWrite(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, {
    values: [...AS, "text", "ref", "fact-type", "assertion-type", "domain", "source-kind", "locator", "trace",
      "supersedes", "supersede-reason", "house", "entity", "entity-kind", "relation", "lifecycle", "volatility",
      "sensitivity", "event-date", "client-scope", "task-scope"],
    aliases: { t: "text" },
  });
  if (a.flags.text === undefined) throw new UsageError("write needs --text (or --text - to read stdin)");
  const text = a.flags.text === "-" ? await io.readStdin() : a.flags.text;
  const factType = oneOf("fact-type", a.flags["fact-type"], READABLE_FACT_TYPES) ?? "lesson";
  if (!(WRITABLE_FACT_TYPES as readonly string[]).includes(factType)) {
    throw new UsageError(`--fact-type ${factType} cannot be written here: dossiers, patterns and pricing outcomes come from the reviewed path, and relationship facts need two entities (use brain_memory_write)`);
  }
  const s = resolveSession(io, a.flags.as);
  // A client-scoped binding writes to its own house at its own cap by default.
  const scoped = bindingDefaults(s.cfg, s.binding.binding);
  const assertionType = oneOf("assertion-type", a.flags["assertion-type"], ASSERTION_TYPES) ?? (factType === "lesson" ? "lesson" : "state");
  const domain = oneOf("domain", a.flags.domain, DOMAINS) ?? "systems";
  const request = buildWriteRequest({
    text,
    binding: s.binding.binding,
    ref: a.flags.ref,
    factType,
    assertionType,
    domain,
    sourceKind: a.flags["source-kind"] ?? "manual",
    locator: a.flags.locator,
    trace: a.flags.trace,
    supersedes: a.flags.supersedes,
    supersedeReason: a.flags["supersede-reason"] ?? "superseded",
    house: a.flags.house ?? scoped.house,
    primaryHouse: s.cfg.primaryHouse,
    entity: a.flags.entity,
    entityKind: a.flags["entity-kind"],
    relation: oneOf("relation", a.flags.relation, RELATIONS),
    lifecycle: oneOf("lifecycle", a.flags.lifecycle, LIFECYCLES),
    volatility: oneOf("volatility", a.flags.volatility, VOLATILITIES) ?? "slow",
    // Unsaid: internal for money and private matters, normal otherwise, so a
    // client's own scoped agent can read ordinary facts about that client.
    sensitivity: oneOf("sensitivity", a.flags.sensitivity, SENSITIVITIES)
      ?? chooseSensitivity({ domain, assertionType, factType, cap: scoped.sensitivity }),
    eventDate: a.flags["event-date"],
    clientScope: a.flags["client-scope"],
    taskScope: a.flags["task-scope"],
  }, new Date());
  return writeRequest(io, s, request, Boolean(a.flags["event-date"]));
}

/** Validate scope against the database, then deliver through the outbox. */
export async function writeRequest(io: Io, s: Session, request: WriteRequest, eventDateGiven: boolean): Promise<number> {
  const ref = request.canonical_ref;
  let db: DbHandle | null = null;
  try {
    db = await connect(io, s, "cli");
  } catch (err) {
    if (!isTransportError(err)) throw err;
    db = null;
  }
  try {
    // House and entity are validated by the database, through the same
    // resolver the write uses. Nothing here keeps a list of valid names.
    if (db && (request.house || request.entity)) {
      let problem: string | null = null;
      try {
        problem = await validateScope(db, s.creds, request.house, request.entity, request.entity_kind);
      } catch (err) {
        if (!isTransportError(err)) throw err;
        await db.close();
        db = null;
      }
      if (problem) {
        const cat = db ? await liveCatalog(io, s, db).catch(() => cachedCatalog(io, s)) : cachedCatalog(io, s);
        io.out(JSON.stringify({ outcome: "refused", ref, error: problem }));
        io.err(`mycobrain-memory: NOT WRITTEN. ${problem}. ${knownList(cat)}. `
          + "Leave --entity off and name the organization in the text, or use --house unassigned.");
        return EXIT.FAIL;
      }
    } else if (!db && request.house) {
      const cat = cachedCatalog(io, s);
      if (cat.source === "cache" && !cat.houses.includes(request.house)) {
        io.err(`mycobrain-memory: warning: house "${request.house}" was not in the last catalog read; the store will decide when the write is delivered.`);
      }
    }

    if (io.env.MYCOBRAIN_MEMORY_OUTBOX === "off") {
      if (!db) throw new MemoryUnavailable("store unreachable and the outbox is off; nothing was written");
      const row = await recordMemory(db, s.creds, request);
      io.out(JSON.stringify({ assertion_id: row.assertion_id, created: row.created, ref, outcome: "committed" }));
      return EXIT.OK;
    }

    let box: Outbox;
    let enq: ReturnType<Outbox["enqueue"]>;
    const owner = newOwner();
    try {
      box = new Outbox(stateDir(io.env, s.cfg));
      enq = box.enqueue(s.binding.binding, request, eventDateGiven, owner);
    } catch (err) {
      // Fail closed. A direct send would skip both durable capture and the
      // ordering check against an unresolved earlier write to this ref.
      const msg = (err as Error).message;
      io.out(JSON.stringify({ outcome: "outbox_unavailable", ref, error: msg }));
      io.err(`mycobrain-memory: NOT WRITTEN. The local outbox is unavailable (${msg}), so this write cannot be protected or ordered. Fix the outbox, then retry.`);
      return EXIT.OUTBOX_UNAVAILABLE;
    }
    const { op, existing, conflict } = enq;
    if (conflict) {
      io.out(JSON.stringify({ outcome: "conflict", outbox_id: op.seq, ref, existing_status: existing }));
      io.err("mycobrain-memory: CONFLICT. This fact is already in the outbox with a different classification "
        + "(house, entity, sensitivity or another field). Nothing was written. To change a stored fact, write a correction with --supersedes.");
      return EXIT.FAIL;
    }
    if (existing) return reportExisting(io, op, ref);
    if (box.hasEarlier(op)) {
      box.release(op.opKey, owner);
      io.out(JSON.stringify({ outcome: "queued_locally", outbox_id: op.seq, ref }));
      io.err("mycobrain-memory: an earlier write to this ref is still waiting in the local outbox, so this one queues behind it. It is NOT in the store yet.");
      return EXIT.QUEUED;
    }
    if (!db) {
      box.markRetry(op.opKey, owner, "store unreachable at first attempt", "transport");
      io.out(JSON.stringify({ outcome: "queued_locally", outbox_id: op.seq, ref }));
      io.err("mycobrain-memory: store unreachable; the write is saved in the local outbox and will be delivered by `mycobrain-memory outbox drain`. It is NOT in the store yet.");
      return EXIT.QUEUED;
    }
    let row;
    try {
      row = await recordMemory(db, s.creds, request);
    } catch (err) {
      if (isTransportError(err)) {
        box.markRetry(op.opKey, owner, redactError(err), "transport");
        io.out(JSON.stringify({ outcome: "queued_locally", outbox_id: op.seq, ref }));
        io.err("mycobrain-memory: store unreachable; the write is saved in the local outbox and will be delivered by `mycobrain-memory outbox drain`. It is NOT in the store yet.");
        return EXIT.QUEUED;
      }
      // The store refused, and the caller is here to see it. Kept as evidence,
      // out of the delivery path, so it does not block later writes to this ref.
      box.discardFirstAttempt(op.opKey, owner, redactError(err));
      io.out(JSON.stringify({ outcome: "refused", ref, error: (err as Error).message }));
      io.err(`mycobrain-memory: NOT WRITTEN. The store refused it: ${(err as Error).message}`);
      return EXIT.FAIL;
    }
    if (!box.markCommitted(op.opKey, owner, row)) {
      io.err("mycobrain-memory: stored, but the local outbox lease lapsed; a drain will confirm it.");
    }
    io.out(JSON.stringify({ assertion_id: row.assertion_id, created: row.created, ref, outcome: "committed" }));
    return EXIT.OK;
  } finally {
    if (db) await db.close();
  }
}

function reportExisting(io: Io, op: OutboxOp, ref: string): number {
  switch (op.status) {
    case "committed":
      io.out(JSON.stringify({ assertion_id: op.assertionId, created: false, ref, outcome: "committed" }));
      return EXIT.OK;
    case "dismissed":
      io.out(JSON.stringify({ outcome: "dismissed", outbox_id: op.seq, ref, error: op.lastError, disposition: op.dispositionNote }));
      io.err(`mycobrain-memory: NOT WRITTEN. This exact write was already refused and dismissed (${op.dispositionNote}; store said: ${op.lastError}). `
        + "Change what it says or how it is classified, or write a correction with --supersedes.");
      return EXIT.FAIL;
    case "needs_review":
      io.out(JSON.stringify({ outcome: "needs_review", outbox_id: op.seq, ref, error: op.lastError }));
      io.err(`mycobrain-memory: this write is held for review in the local outbox: ${op.lastError}`);
      return EXIT.FAIL;
    default:
      io.out(JSON.stringify({ outcome: "queued_locally", outbox_id: op.seq, ref }));
      io.err("mycobrain-memory: this write is already waiting in the local outbox; it is NOT in the store yet.");
      return EXIT.QUEUED;
  }
}

// ── outbox ─────────────────────────────────────────────────────────────────

export async function cmdOutbox(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: [...AS, "limit", "max-seconds", "id", "note"] });
  const action = a.positionals[0];
  if (!action || !["drain", "list", "status", "dismiss"].includes(action)) {
    throw new UsageError("outbox needs an action: drain, list, or dismiss --id N --note \"...\"");
  }
  const cfg = loadConfig(io.env);
  let box: Outbox;
  try {
    box = new Outbox(stateDir(io.env, cfg));
  } catch (err) {
    io.out(JSON.stringify({ outcome: "outbox_unavailable", error: (err as Error).message }));
    return EXIT.OUTBOX_UNAVAILABLE;
  }
  if (action === "list" || action === "status") {
    io.out(JSON.stringify({
      ...box.status(),
      ops: box.all().filter((o) => o.status !== "committed").map((o) => ({
        id: o.seq, status: o.status, binding: o.binding, ref: o.canonicalRef, attempts: o.attempts,
        error: o.lastError, created_at: o.createdAt, content: clip(o.request.content, 120), note: o.dispositionNote,
      })),
    }, null, 2));
    return EXIT.OK;
  }
  if (action === "dismiss") {
    const id = intFlag(a, "id", 0, 1, Number.MAX_SAFE_INTEGER);
    if (!id || !a.flags.note) throw new UsageError("outbox dismiss needs --id and --note (who reviewed it and why)");
    if (!box.dismiss(id, a.flags.note)) {
      io.err(`mycobrain-memory: no held write with id ${id}`);
      return EXIT.FAIL;
    }
    io.out(JSON.stringify({ dismissed: id, note: a.flags.note, kept: "request retained in the outbox as evidence" }));
    return EXIT.OK;
  }
  return drainOutbox(io, cfg, box, intFlag(a, "limit", 200, 1, 100_000), Number(a.flags["max-seconds"] ?? 90));
}

export interface DrainSummary {
  attempted: number;
  committed: number;
  recovered_duplicates: number;
  lease_lost: number;
  needs_review: number;
  transport_error: string | null;
  credential_errors: Record<string, string>;
  budget_exhausted: boolean;
}

export async function drainOutbox(io: Io, cfg: MemoryConfig, box: Outbox, limit: number, maxSeconds: number): Promise<number> {
  const summary = await drainOutboxSummary(io, cfg, box, limit, maxSeconds);
  io.out(JSON.stringify({ ...summary, outbox: box.status() }));
  if (summary.needs_review || Object.keys(summary.credential_errors).length) return EXIT.FAIL;
  return summary.transport_error ? EXIT.QUEUED : EXIT.OK;
}

/** Deliver what the outbox holds; counts only, nothing printed. Used by the command and the worker. */
export async function drainOutboxSummary(io: Io, cfg: MemoryConfig, box: Outbox, limit: number, maxSeconds: number,
  signal?: AbortSignal): Promise<DrainSummary> {
  const started = Date.now();
  const owner = newOwner();
  const summary: DrainSummary = {
    attempted: 0, committed: 0, recovered_duplicates: 0, lease_lost: 0, needs_review: 0,
    transport_error: null, credential_errors: {}, budget_exhausted: false,
  };
  const skip = new Set<string>();
  const dbs = new Map<string, DbHandle>();
  try {
    for (;;) {
      if (signal?.aborted) break;
      if (summary.attempted >= limit || Date.now() - started > maxSeconds * 1000) {
        summary.budget_exhausted = true;
        break;
      }
      const op = box.claimNext(owner, skip);
      if (!op) break;
      const b = resolveBinding(io.env, cfg, op.binding);
      if (!b.databaseUrl || !b.audience || !b.credential) {
        // A configuration fault for one binding; other bindings keep going.
        box.markRetry(op.opKey, owner, "credentials: binding not configured", "credentials");
        summary.credential_errors[op.binding] = "binding not configured (audience, credential or database URL missing)";
        skip.add(op.binding);
        continue;
      }
      const creds: Creds = { credential: b.credential, audience: b.audience };
      summary.attempted++;
      let db = dbs.get(b.databaseUrl);
      try {
        if (!db) {
          const s: Session = { cfg, binding: b, creds, url: b.databaseUrl };
          db = await connect(io, s, "cli");
          dbs.set(b.databaseUrl, db);
        }
        const row = await recordMemory(db, creds, op.request);
        if (!box.markCommitted(op.opKey, owner, row)) {
          summary.lease_lost++;
          continue;
        }
        if (row.created) summary.committed++;
        else summary.recovered_duplicates++;
      } catch (err) {
        if (isTransportError(err)) {
          box.markRetry(op.opKey, owner, redactError(err), "transport");
          summary.transport_error = redactError(err);
          break;
        }
        if (box.markNeedsReview(op.opKey, owner, redactError(err))) summary.needs_review++;
        else summary.lease_lost++;
      }
    }
  } finally {
    for (const db of dbs.values()) await db.close();
  }
  return summary;
}

// ── dossier ────────────────────────────────────────────────────────────────

export async function cmdDossier(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: [...AS, "format", "entity-kind"] });
  const asked = a.positionals.join(" ").trim();
  if (!asked) throw new UsageError("dossier needs an entity name, or text that names one");
  const format = oneOf("format", a.flags.format, ["text", "json"]) ?? "text";
  const s = resolveSession(io, a.flags.as);
  const db = await connect(io, s, "cli");
  try {
    const cat = await liveCatalog(io, s, db);
    const exact = cat.entities.find((e) => e.toLowerCase() === asked.toLowerCase());
    const entity = exact ?? entityIn(asked, cat.entities) ?? asked;
    let rows: RecallRow[];
    try {
      rows = await readContext(db, s.creds, { entity, entityKind: a.flags["entity-kind"] ?? null, factType: "dossier", limit: 1 });
    } catch (err) {
      if ((err as { code?: string }).code === "22023") {
        io.err(`mycobrain-memory: ${(err as Error).message}. ${knownList(cat)}.`);
        return EXIT.FAIL;
      }
      throw err;
    }
    const row = rows[0];
    if (format === "json") {
      io.out(JSON.stringify(row
        ? { entity, assertion_id: row.assertion_id, written: row.recorded_at?.toISOString() ?? null, dossier: row.content }
        : { entity, dossier: null }));
      return EXIT.OK;
    }
    if (!row) return EXIT.OK;
    io.out([
      `## Memory: standing brief on ${entity}`, "", row.content, "",
      `Regenerated ${row.recorded_at ? row.recorded_at.toISOString().slice(0, 10) : "recently"} from that entity's recorded facts. `
        + "It is derived, so it loses to any fact it disagrees with; check the underlying facts before acting on a number.",
    ].join("\n"));
    return EXIT.OK;
  } finally {
    await db.close();
  }
}

// ── health ─────────────────────────────────────────────────────────────────

export async function cmdHealth(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: [...AS] });
  const cfg = loadConfig(io.env);
  const b = resolveBinding(io.env, cfg, a.flags.as);
  const report: Record<string, unknown> = {
    config: configPath(io.env),
    binding: b.binding,
    database: redactUrl(b.databaseUrl),
    sources: b.sources,
    store: "portable-memory",
  };
  try {
    report.outbox = new Outbox(stateDir(io.env, cfg)).status();
  } catch (err) {
    report.outbox = { unavailable: (err as Error).message };
  }
  try {
    report.worker = workerStatus(io.env, cfg);
  } catch (err) {
    report.worker = { unavailable: (err as Error).message };
  }
  const probe = await embedQuery("health check", { baseUrl: cfg.ollamaUrl, model: cfg.embedModel, timeoutMs: 1500, fetchImpl: io.fetchImpl });
  report.embedder = probe ? "reachable" : "unreachable (recall stays lexical)";
  let s: Session;
  try {
    s = resolveSession(io, a.flags.as);
  } catch (err) {
    report.reachable = false;
    report.error = (err as Error).message;
    io.out(JSON.stringify(report, null, 2));
    return EXIT.FAIL;
  }
  let db: DbHandle;
  try {
    db = await connect(io, s, "cli");
  } catch (err) {
    report.reachable = false;
    report.error = redactError(err);
    io.out(JSON.stringify(report, null, 2));
    return EXIT.FAIL;
  }
  try {
    // Counted through the gateway, a page at a time: the gateway clamps a
    // read to 100 rows, so asking for more would report a full store as 100.
    const seen = new Set<string>();
    let newest: Date | null = null;
    let knownAt: string | null = null;
    let pages = 0;
    while (pages < 200) {
      const rows = await readContext(db, s.creds, { knownAt, limit: 100 });
      pages++;
      if (!rows.length) break;
      const before = seen.size;
      let oldest: Date | null = null;
      for (const r of rows) {
        seen.add(r.assertion_id);
        if (r.recorded_at && (!newest || r.recorded_at > newest)) newest = r.recorded_at;
        if (r.recorded_at && (!oldest || r.recorded_at < oldest)) oldest = r.recorded_at;
      }
      if (rows.length < 100 || (knownAt !== null && seen.size === before) || !oldest) break;
      knownAt = oldest.toISOString();
    }
    const cat = await liveCatalog(io, s, db);
    Object.assign(report, {
      reachable: true,
      readable_assertions: seen.size,
      newest_write: newest ? newest.toISOString() : null,
      pages_walked: pages,
      owner: cat.owner,
      houses: cat.houses,
      entities: cat.entities.length,
    });
    io.out(JSON.stringify(report, null, 2));
    return EXIT.OK;
  } catch (err) {
    report.reachable = false;
    report.error = redactError(err);
    io.out(JSON.stringify(report, null, 2));
    return EXIT.FAIL;
  } finally {
    await db.close();
  }
}

// ── config ─────────────────────────────────────────────────────────────────

const WORKER_SECTIONS = new Set(["worker", "harvest", "embed", "dream", "backup"]);

const SETTABLE = new Set(["databaseUrl", "databaseUrlRef", "adminDatabaseUrlRef", "binding", "audience", "credentialRef",
  "ownerName", "businessName", "primaryHouse", "template", "templatePath", "ownerRole", "adminDatabase", "stateDir", "ollamaUrl", "embedModel", "hookSemantic", "connectTimeoutMs", "statementTimeoutMs"]);

export async function cmdConfig(io: Io, argv: string[]): Promise<number> {
  const a: ParsedArgs = parseArgs(argv, { values: [] });
  const [action, key, ...rest] = a.positionals;
  if (action === "path") {
    io.out(configPath(io.env));
    return EXIT.OK;
  }
  const cfg = loadConfig(io.env);
  if (action === "show") {
    const shown: MemoryConfig = { ...cfg, databaseUrl: cfg.databaseUrl ? redactUrl(cfg.databaseUrl) : undefined };
    io.out(JSON.stringify({ path: configPath(io.env), config: shown }, null, 2));
    return EXIT.OK;
  }
  if (action === "set" && key && rest.length) {
    const value = rest.join(" ");
    const parts = key.split(".");
    if (key === "credential" || parts[parts.length - 1] === "credential") {
      throw new UsageError("the config never holds a credential; set credentialRef to env:NAME or file:/path");
    }
    if (/^(databaseUrlRef|adminDatabaseUrlRef)$/.test(key) && !/^(env|file):./.test(value)) {
      throw new UsageError(`${key} must be env:NAME or file:/path`);
    }
    if (parts[parts.length - 1] === "credentialRef" && !/^(env|file):./.test(value)) {
      throw new UsageError("credentialRef must be env:NAME or file:/path; the config never holds the credential itself");
    }
    if (WORKER_SECTIONS.has(parts[0]) && parts.length >= 2) {
      const leaf = parts[parts.length - 1];
      if (/(apikey|password|secret|token)$/i.test(leaf) || (/databaseurl$/i.test(leaf) && parts[0] === "backup")) {
        throw new UsageError(`${key} would hold a secret; use a reference (e.g. ${parts.slice(0, -1).join(".")}.${leaf}Ref env:NAME)`);
      }
      if (/Ref$/.test(leaf) && !/^(env|file):./.test(value)) throw new UsageError(`${key} must be env:NAME or file:/path`);
      // Numbers, booleans, arrays and objects are given as JSON; anything else is a string.
      let typed: unknown = value;
      try {
        typed = JSON.parse(value);
      } catch {
        typed = value;
      }
      let node = cfg as Record<string, unknown>;
      for (const part of parts.slice(0, -1)) {
        const next = node[part];
        if (!next || typeof next !== "object" || Array.isArray(next)) node[part] = {};
        node = node[part] as Record<string, unknown>;
      }
      node[leaf] = typed;
    } else if (parts[0] === "bindings" && parts.length === 3 && ["audience", "credentialRef"].includes(parts[2])) {
      cfg.bindings = cfg.bindings ?? {};
      cfg.bindings[parts[1]] = { ...(cfg.bindings[parts[1]] ?? {}), [parts[2]]: value };
    } else if (SETTABLE.has(key)) {
      const typed: unknown = key === "hookSemantic" ? value === "true"
        : key.endsWith("TimeoutMs") ? Number(value) : value;
      (cfg as Record<string, unknown>)[key] = typed;
    } else {
      throw new UsageError(`cannot set ${key}; settable: ${[...SETTABLE].join(", ")}, bindings.<name>.audience, bindings.<name>.credentialRef, `
        + "and worker.*, harvest.*, embed.*, dream.*, backup.* (values as JSON or plain text)");
    }
    io.out(saveConfig(io.env, cfg));
    return EXIT.OK;
  }
  throw new UsageError("config needs: path | show | set <key> <value>");
}
