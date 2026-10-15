/**
 * Dream: the reviewed layer that looks at the pile of facts as a whole.
 *
 * Off by default (`dream.enabled`). When on, one pass:
 *
 *   duplicate     the same fact recorded more than once
 *   conflict      two facts that cannot both be true
 *   staleness     a fact on a clock (a live quote, an open deal) nobody has
 *                 confirmed since it was written
 *   relationship  a business fact that names two or three known entities and
 *                 is filed under none, so it answers no entity-scoped read
 *   dossier       a standing brief on one entity, regenerated from its facts
 *   pattern       something true across two or more entities that no single
 *                 conversation contains
 *
 * Every one of these is a PROPOSAL through the 0006 gateway functions. Nothing
 * here applies anything: in the open-source default a dossier waits for review
 * like everything else, even though the schema would let it apply directly.
 * `mycobrain-memory review approve` is the only path from a proposal to the
 * store, and it runs under a separate binding that holds `admin`, so the
 * binding that proposes can never approve its own work.
 *
 * Rules carried over from the job this replaces, each for a reason:
 * - Proposals are keyed on a hash of their inputs, so a sweep over everything
 *   every night writes only what moved, and a rejected finding is not raised
 *   again from evidence that has not changed.
 * - Two atoms are compared only within one scope (house, entity, client and
 *   task scope, sensitivity, fact type): merging across scopes would move a
 *   fact across a read boundary.
 * - A pair that differs in any figure, date, comparative or negation is two
 *   facts, whatever a model says. That gate runs before and after the model.
 * - A conflict is never resolved here. The protocol resolves by authority, and
 *   this job cannot rank one source against another.
 * - A pattern must cite at least two different entities and name none of them,
 *   or it is a fact about one client that would surface in another's session.
 * - A queue nobody can finish reading is a queue nobody reads, so each kind is
 *   capped per run and skipped while its open queue is full.
 */
import crypto from "node:crypto";
import type { Queryable } from "../db.js";
import type { Creds } from "../gateway.js";
import { type AtomRow, placements, walkCorpus } from "./corpus.js";
import type { Logger } from "./log.js";
import type { ModelProvider } from "./model.js";
import type { DreamKind, WorkerSettings } from "./settings.js";

export const GENERATOR = "mycobrain-dream/1";
const NEAR = 0.65;
const CONFLICT_FLOOR = 0.45;
const MIN_TOKENS = 6;
const MODEL_BATCH = 30;
const MAX_DOSSIER_ATOMS = 240;
const BUSINESS_DOMAINS = new Set(["revenue", "delivery", "positioning", "relationship"]);

// ── text helpers ───────────────────────────────────────────────────────────

/** The sentence itself, compared as text: NFC, collapsed whitespace, one trailing period dropped. Case is kept. */
export function factKey(text: string): string {
  const t = text.normalize("NFC").split(/\s+/).filter(Boolean).join(" ");
  return t.endsWith(".") ? t.slice(0, -1).trimEnd() : t;
}

const STOP = new Set(("the a an and or of in on at to for with from by is are was were that this it its as be been has have had "
  + "not no but if then than these those am do does did doing having into over about we our you your i me my he she they "
  + "them there here can could should would will just now get got make made use used using").split(" "));

export function tokens(text: string): Set<string> {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  return new Set(words.filter((w) => (w.length > 2 || !/^[\x00-\x7f]*$/.test(w)) && !STOP.has(w)));
}

export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

const DATE_ANY = String.raw`(?:\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}/\d{1,2}/\d{2,4}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s+\d{4})?\b)`;
const FIGURE = new RegExp(DATE_ANY + String.raw`|(?:[<>≤≥]=?\s*)?[+\-−]?\s?(?:[$€£¥₹]\s?)?\d[\d,]*(?:\.\d+)?(?:\s?[km]\b|\s?%)?`, "gi");
const COMPARATIVE = /\b(?:at least|at most|more than|less than|fewer than|greater than|up to|under|over|above|below|minimum|maximum|no more than|no less than)\b/gi;
const NEGATION = /\b(?:not|no|never|cannot|can't|won't|isn't|aren't|wasn't|didn't|doesn't|without)\b/i;

/** What two copies of one fact must agree on: every figure and date, every comparative, and polarity. */
export function substance(text: string): string {
  const figures = (text.match(FIGURE) ?? []).map((f) => factKey(f).replace(/\s+/g, "")).sort();
  const comparatives = (text.match(COMPARATIVE) ?? []).map((c) => c.toLowerCase()).sort();
  return JSON.stringify([figures, comparatives, NEGATION.test(text)]);
}

export function scopeKey(r: AtomRow): string {
  return JSON.stringify([r.house_slug, r.entity_name, r.client_scope, r.task_scope, r.sensitivity, r.fact_type, r.assertion_type]);
}

/** Which copy survives: the one a recall already prefers (authority, confidence, confirmations, then recency). */
function rank(r: AtomRow): [number, number, number, number] {
  return [r.authority_rank, r.confidence, r.confirmations, r.recorded_at.getTime()];
}

function better(a: AtomRow, b: AtomRow): number {
  const x = rank(a);
  const y = rank(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}

export function digestOf(ids: string[], extra = ""): Buffer {
  const h = crypto.createHash("sha256");
  for (const id of [...ids].sort()) h.update(id + "\0");
  if (extra) h.update(extra);
  return h.digest();
}

function clip(text: string, n: number): string {
  const t = text.split(/\s+/).filter(Boolean).join(" ");
  return t.length <= n ? t : t.slice(0, n - 1) + "…";
}

function wholeWord(text: string, name: string): boolean {
  const norm = (s: string) => " " + s.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim() + " ";
  const cue = norm(name).trim();
  return Boolean(cue) && norm(text).includes(` ${cue} `);
}

// ── findings ───────────────────────────────────────────────────────────────

export interface Proposal {
  kind: DreamKind;
  inputIds: string[];
  inputHash: Buffer;
  rationale: string;
  payload: Record<string, unknown>;
}

type Pair = { left: AtomRow; right: AtomRow; score: number };

function candidatePairs(rows: AtomRow[]): { pairs: Array<[string, string]>; bags: Map<string, Set<string>> } {
  const index = new Map<string, string[]>();
  const bags = new Map<string, Set<string>>();
  for (const r of rows) {
    const bag = tokens(r.content);
    if (bag.size < MIN_TOKENS) continue;
    bags.set(r.assertion_id, bag);
    for (const w of bag) {
      const list = index.get(w) ?? [];
      list.push(r.assertion_id);
      index.set(w, list);
    }
  }
  const pairs = new Set<string>();
  for (const ids of index.values()) {
    // A token in one atom pairs with nothing; a token in hundreds pairs everything.
    if (ids.length < 2 || ids.length > 40) continue;
    const sorted = [...ids].sort();
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) pairs.add(sorted[i] + "|" + sorted[j]);
  }
  return { pairs: [...pairs].map((p) => p.split("|") as [string, string]), bags };
}

/** Exact copies (certain) and near pairs (for a model to judge). */
export function findDuplicates(rows: AtomRow[]): { groups: Array<{ survivor: AtomRow; redundant: AtomRow[]; basis: string; reason: string }>; near: Pair[]; claimed: Set<string> } {
  const claimed = new Set<string>();
  const groups: Array<{ survivor: AtomRow; redundant: AtomRow[]; basis: string; reason: string }> = [];
  const exact = new Map<string, AtomRow[]>();
  for (const r of rows) {
    const key = JSON.stringify([factKey(r.content), scopeKey(r), r.event_date]);
    exact.set(key, [...(exact.get(key) ?? []), r]);
  }
  for (const members of exact.values()) {
    if (members.length < 2) continue;
    members.sort(better);
    for (const m of members) claimed.add(m.assertion_id);
    groups.push({ survivor: members[0], redundant: members.slice(1), basis: "exact",
      reason: "Identical text recorded more than once in the same scope and for the same date." });
  }
  const byId = new Map(rows.map((r) => [r.assertion_id, r]));
  const { pairs, bags } = candidatePairs(rows);
  const near: Pair[] = [];
  for (const [a, b] of pairs) {
    if (claimed.has(a) || claimed.has(b)) continue;
    const left = byId.get(a) as AtomRow;
    const right = byId.get(b) as AtomRow;
    if (scopeKey(left) !== scopeKey(right)) continue;
    if (substance(left.content) !== substance(right.content)) continue;
    const score = jaccard(bags.get(a) ?? new Set(), bags.get(b) ?? new Set());
    if (score >= NEAR) near.push({ left, right, score });
  }
  near.sort((x, y) => y.score - x.score);
  return { groups, near: near.slice(0, MODEL_BATCH), claimed };
}

export function findConflicts(rows: AtomRow[], claimed: Set<string>): Pair[] {
  const byId = new Map(rows.map((r) => [r.assertion_id, r]));
  const { pairs, bags } = candidatePairs(rows);
  const money = /\$\s?[\d,]+(?:\.\d+)?[km]?|\b\d+(?:\.\d+)?\s?%/gi;
  const out: Pair[] = [];
  for (const [a, b] of pairs) {
    if (claimed.has(a) || claimed.has(b)) continue;
    const left = byId.get(a) as AtomRow;
    const right = byId.get(b) as AtomRow;
    if (scopeKey(left) !== scopeKey(right) || !left.entity_name) continue;
    const score = jaccard(bags.get(a) ?? new Set(), bags.get(b) ?? new Set());
    // Strictly below the duplicate band: above it the question is "one fact?",
    // below it "can both be true?". One pair, one question.
    if (score < CONFLICT_FLOOR || score >= NEAR) continue;
    const lf = new Set(left.content.match(money) ?? []);
    const rf = new Set(right.content.match(money) ?? []);
    const figuresDiffer = lf.size > 0 && rf.size > 0 && ([...lf].some((x) => !rf.has(x)) || [...rf].some((x) => !lf.has(x)));
    const negated = NEGATION.test(left.content) !== NEGATION.test(right.content);
    if (figuresDiffer || negated) out.push({ left, right, score });
  }
  return out.sort((x, y) => y.score - x.score).slice(0, MODEL_BATCH);
}

export function findStale(rows: AtomRow[], staleDays: Record<string, number>, now = new Date()): Array<{ age: number; row: AtomRow }> {
  const out: Array<{ age: number; row: AtomRow }> = [];
  for (const r of rows) {
    const limit = staleDays[r.volatility];
    if (!limit || r.derived) continue;
    const since = r.last_confirmed ?? r.recorded_at;
    const age = Math.floor((now.getTime() - since.getTime()) / 86_400_000);
    if (age >= limit) out.push({ age, row: r });
  }
  return out.sort((a, b) => b.age - a.age);
}

export function findUnfiled(rows: AtomRow[], entities: string[]): Array<{ named: string[]; row: AtomRow }> {
  const out: Array<{ named: string[]; row: AtomRow }> = [];
  for (const r of rows) {
    if (r.entity_name || r.fact_type === "lesson" || r.derived || !BUSINESS_DOMAINS.has(r.domain)) continue;
    const named = entities.filter((e) => wholeWord(r.content, e)).sort();
    // Two or three. An atom naming eight organizations is a roundup, and
    // "which one owns it?" has no answer.
    if (named.length >= 2 && named.length <= 3) out.push({ named, row: r });
  }
  return out;
}

// ── model adjudication ─────────────────────────────────────────────────────

function renderPairs(pairs: Pair[]): string {
  return pairs.map((p, i) => [
    `${i + 1}. (overlap ${p.score.toFixed(2)}, ${p.left.entity_name ?? "unfiled"})`,
    `   A [${p.left.event_date ?? "undated"}] ${p.left.content.trim()}`,
    `   B [${p.right.event_date ?? "undated"}] ${p.right.content.trim()}`,
  ].join("\n")).join("\n");
}

export const DUPLICATE_PROMPT = `You are deciding, for each numbered pair below, whether the two lines record THE SAME FACT or two different facts that merely sound alike.

THE SAME FACT means: an agent that read only one of them would not be missing anything the other one says. A correction of a number is NOT the same fact.

DIFFERENT FACTS, even when the wording is close:
- different amounts, dates of the underlying event, people, or outcomes
- one says a thing was decided, the other says it was proposed
- one adds a reason, a condition or a consequence the other does not have
- the same sentence about two different clients or two different deals

Answer with JSON and nothing else: a list of objects, one per pair you judge to be the same fact. Omit every pair you do not. Omitting is the safe answer and the common one.

[{"pair": <number>, "keep": "A" or "B", "why": "<one clause, under 20 words>"}]

"keep" is the line that should survive: the one that says more, or the later one when they say the same thing.

PAIRS
`;

export const CONFLICT_PROMPT = `You are deciding, for each numbered pair below, whether the two recorded facts CONTRADICT each other: whether both cannot be true at once.

A contradiction is: different amounts for the same thing, opposite decisions on the same question, one saying delivered and the other saying owed, mutually exclusive states.

NOT a contradiction: the same state recorded on two dates, a figure changing over time where the text makes the change explicit, two different things described similarly, a range and a point inside it.

Answer with JSON and nothing else, listing only genuine contradictions:

[{"pair": <number>, "summary": "<what is in conflict, one sentence, naming both figures or positions and both dates>"}]

Return [] if none of these contradict. That is a correct and common answer.

PAIRS
`;

/** The whole response as a JSON list (one surrounding code fence allowed), or null. */
export function strictJsonList(body: string): unknown[] | null {
  let text = (body ?? "").trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*)\n```$/.exec(text);
  if (fenced) text = fenced[1].trim();
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Duplicate verdicts: exactly {pair, keep, why}, in range, each pair answered once. Anything else abstains. */
export function validVerdicts(body: string, count: number): Map<number, { keep: "A" | "B"; why: string }> {
  const items = strictJsonList(body);
  const out = new Map<number, { keep: "A" | "B"; why: string }>();
  if (!items) return out;
  const seen = new Map<number, number>();
  for (const v of items) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>;
    const n = o.pair;
    if (typeof n !== "number" || !Number.isInteger(n)) {
      if (typeof n === "string" && /^\d+$/.test(n.trim())) seen.set(Number(n), (seen.get(Number(n)) ?? 0) + 1);
      continue;
    }
    seen.set(n, (seen.get(n) ?? 0) + 1);
    const keys = Object.keys(o).sort().join(",");
    if (keys !== "keep,pair,why" || n < 1 || n > count) continue;
    if ((o.keep !== "A" && o.keep !== "B") || typeof o.why !== "string" || !o.why.trim()) continue;
    out.set(n, { keep: o.keep, why: o.why.trim() });
  }
  for (const n of [...out.keys()]) if ((seen.get(n) ?? 0) !== 1) out.delete(n);
  return out;
}

async function adjudicateDuplicates(model: ModelProvider, pairs: Pair[], timeoutMs: number, signal?: AbortSignal) {
  if (!pairs.length) return { decided: [], error: null as string | null };
  const res = await model.complete(DUPLICATE_PROMPT + renderPairs(pairs), { timeoutMs, signal });
  if (res.error !== undefined) return { decided: [], error: res.error };
  const decided: Array<{ survivor: AtomRow; redundant: AtomRow[]; basis: string; reason: string }> = [];
  for (const [n, v] of [...validVerdicts(res.text, pairs.length)].sort((a, b) => a[0] - b[0])) {
    const { left, right } = pairs[n - 1];
    // Rechecked on the pair: a verdict can never widen what the gates allowed.
    if (scopeKey(left) !== scopeKey(right) || substance(left.content) !== substance(right.content)) continue;
    let [survivor, redundant] = v.keep === "A" ? [left, right] : [right, left];
    let why = v.why;
    // Never keep the copy a recall would rank lower.
    if (better(survivor, redundant) > 0) {
      [survivor, redundant] = [redundant, survivor];
      why += "; survivor switched to the higher-ranked copy";
    }
    decided.push({ survivor, redundant: [redundant], basis: "judged", reason: why });
  }
  return { decided, error: null as string | null };
}

async function adjudicateConflicts(model: ModelProvider, pairs: Pair[], timeoutMs: number, signal?: AbortSignal) {
  if (!pairs.length) return { found: [] as Array<{ summary: string; rows: AtomRow[] }>, error: null as string | null };
  const res = await model.complete(CONFLICT_PROMPT + renderPairs(pairs), { timeoutMs, signal });
  if (res.error !== undefined) return { found: [], error: res.error };
  const found: Array<{ summary: string; rows: AtomRow[] }> = [];
  for (const v of strictJsonList(res.text) ?? []) {
    if (!v || typeof v !== "object") continue;
    const o = v as Record<string, unknown>;
    const i = Number(o.pair) - 1;
    const summary = typeof o.summary === "string" ? o.summary.trim() : "";
    if (!Number.isInteger(i) || i < 0 || i >= pairs.length || summary.length < 20) continue;
    found.push({ summary, rows: [pairs[i].left, pairs[i].right] });
  }
  return { found, error: null as string | null };
}

// ── dossiers and patterns ──────────────────────────────────────────────────

export const DOSSIER_PROMPT = `You are writing the standing brief on ONE organization, for an agent that will read it months from now with nothing else on screen.

Everything below is what the memory store currently holds about {entity}. Each line is a recorded fact with the date it became true. Write the brief from these lines and from nothing else.

HARD RULES
- Invent nothing. Every number, name, date and commitment must appear in the facts below.
- Where the facts contradict each other, say so plainly and name both dates. Do not pick a winner.
- No preamble and no closing. Start with the first heading.
- Under 350 words. Write plainly, the way you would brief a colleague about to join the call.

SHAPE: use these headings, and drop any heading the facts cannot fill:

## Where it stands
## Money
## Owed, and by whom
## People
## Watch

FACTS ON RECORD
{facts}
`;

export const PATTERN_PROMPT = `You are looking for what is true across the owner's client work, not within any one engagement.

Below are recorded facts, grouped by the organization each belongs to. Propose at most {max} patterns. Proposing none is a correct and common answer: a weak pattern costs more than a missing one, because it will be read as settled.

A pattern is a claim about how this business behaves, supported by evidence from at least TWO DIFFERENT organizations below: pricing behavior, recurring objections and what moved them, where delivery slips, what buyers consistently misunderstand or care about.

NOT a pattern: a summary of the week, anything about the owner's own tooling, one client's situation restated, or a truism true of any business.

HARD RULES
- NEVER name a client, a person or a project in the pattern text. Write "one client", "two engagements".
- Every number in the pattern must appear in the facts.
- Cite the organizations the evidence came from in "entities", using the exact group headings below.

OUTPUT: a JSON array and nothing else. Each object:
{"pattern": "<the claim, one or two sentences, no organization named>", "entities": ["<heading>", "<heading>"], "evidence": "<what in the facts supports it>", "confidence": "<why this might be wrong>"}

THE FACTS
{corpus}
`;

function renderFacts(rows: AtomRow[]): string {
  return rows.map((r) => `- [${r.event_date ?? "undated"} · ${r.domain}/${r.assertion_type}] ${r.content.split(/\s+/).join(" ")}`).join("\n");
}

function mostCommon(values: Array<string | null>): string | null {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: string | null = null;
  let n = 0;
  for (const [v, c] of counts) if (c > n) { best = v; n = c; }
  return best;
}

export function dossierInputHash(rows: AtomRow[]): Buffer {
  const h = crypto.createHash("sha256");
  for (const r of [...rows].sort((a, b) => a.assertion_id.localeCompare(b.assertion_id))) h.update(r.assertion_id + "\0" + r.content + "\0");
  return h.digest();
}

export function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "entity";
}

/** A pattern names no known entity or house, and cites two or more groups. */
export function admissible(candidate: Record<string, unknown>, groups: Map<string, AtomRow[]>, forbidden: string[]):
  { text: string; entities: string[] } | { why: string } {
  const text = String(candidate.pattern ?? "").trim();
  const cited = [...new Set((Array.isArray(candidate.entities) ? candidate.entities : []).map(String).filter((e) => groups.has(e)))];
  if (text.length < 40) return { why: "too short to judge" };
  if (cited.length < 2) return { why: `evidence from ${cited.length} organization(s); needs 2` };
  const named = forbidden.filter((name) => wholeWord(text, name) || wholeWord(text, name.replace(/-/g, " ")));
  if (named.length) return { why: "names a known entity or house" };
  return { text, entities: cited.sort() };
}

// ── the pass ───────────────────────────────────────────────────────────────

export interface DreamSummary {
  atoms: number;
  truncated_slices: number;
  found: Record<string, number>;
  proposed: Record<string, number>;
  unchanged: number;
  skipped: Record<string, string>;
  errors: string[];
  runs: number;
  merge_hook: string;
  dry_run: boolean;
}

export interface DreamDeps {
  model: ModelProvider | null;
  log: Logger;
  signal?: AbortSignal;
  now?: () => Date;
  /** Receives each would-be proposal on a dry run, for the terminal. Never logged. */
  onPreview?: (p: Proposal) => void;
}

interface Catalog { houses: string[]; entities: string[] }

async function openRuns(db: Queryable, creds: Creds, kind: DreamKind, rows: AtomRow[], cache: Map<string, string>): Promise<string> {
  const have = cache.get(kind);
  if (have) return have;
  const res = await db.query("select memory.open_dream_run($1, $2, $3, null, now(), $4) as id",
    [creds.credential, creds.audience, `${GENERATOR}/${kind}`, digestOf(rows.map((r) => r.assertion_id), kind)]);
  const id = String(res.rows[0].id);
  cache.set(kind, id);
  return id;
}

async function openCount(db: Queryable, creds: Creds, kind: DreamKind): Promise<number> {
  const res = await db.query("select count(*)::int as n from memory.list_dream_proposals($1, $2, 'open', $3, 200)",
    [creds.credential, creds.audience, kind]);
  return Number(res.rows[0].n);
}

async function alreadyProposed(db: Queryable, creds: Creds, kind: DreamKind, hash: Buffer): Promise<boolean> {
  const res = await db.query("select status::text from memory.dream_proposal_for_inputs($1, $2, $3, $4)",
    [creds.credential, creds.audience, kind, hash]);
  return res.rows.length > 0;
}

function duplicateProposal(g: { survivor: AtomRow; redundant: AtomRow[]; basis: string; reason: string }): Proposal {
  const ids = [g.survivor.assertion_id, ...g.redundant.map((r) => r.assertion_id)];
  return {
    kind: "duplicate", inputIds: ids, inputHash: digestOf(ids),
    rationale: `${ids.length} atoms record one fact. ${g.reason} Keeping: ${clip(g.survivor.content, 200)}`,
    payload: { survivor: g.survivor.assertion_id, redundant: g.redundant.map((r) => r.assertion_id), reason: g.reason, basis: g.basis },
  };
}

/**
 * One Dream pass. Proposes; never applies. Returns counts only.
 */
export async function runDream(db: Queryable, creds: Creds, settings: WorkerSettings["dream"], cat: Catalog, deps: DreamDeps,
  opts: { dryRun?: boolean; kinds?: DreamKind[] } = {}): Promise<DreamSummary> {
  const kinds = new Set(opts.kinds ?? settings.kinds);
  const dry = Boolean(opts.dryRun);
  const timeoutMs = settings.timeoutSeconds * 1000;
  const summary: DreamSummary = {
    atoms: 0, truncated_slices: 0, found: {}, proposed: {}, unchanged: 0, skipped: {}, errors: [], runs: 0,
    merge_hook: "not_available", dry_run: dry,
  };
  const walk = await walkCorpus(db, creds, cat.houses);
  const all = walk.rows;
  const atoms = all.filter((r) => !r.derived);
  summary.atoms = atoms.length;
  summary.truncated_slices = walk.truncatedSlices;
  const entities = [...new Set([...cat.entities, ...atoms.map((r) => r.entity_name).filter((e): e is string => Boolean(e))])];
  const runs = new Map<string, string>();
  const proposals: Proposal[] = [];
  const model = deps.model;
  const needModel = (kind: string) => {
    if (!model) summary.skipped[kind] = "no model provider (provider none)";
    return model;
  };

  // Duplicates and conflicts share the claimed set: an atom in a duplicate
  // group is never also half of a conflict.
  let claimed = new Set<string>();
  if (kinds.has("duplicate") || kinds.has("conflict")) {
    const d = findDuplicates(atoms);
    claimed = d.claimed;
    if (kinds.has("duplicate")) {
      const groups = [...d.groups];
      if (d.near.length && !dry && needModel("duplicate")) {
        const r = await adjudicateDuplicates(model as ModelProvider, d.near, timeoutMs, deps.signal);
        if (r.error) summary.errors.push(`duplicate:${r.error}`);
        groups.push(...r.decided);
      }
      summary.found.duplicate = groups.length;
      proposals.push(...groups.map(duplicateProposal));
    }
    if (kinds.has("conflict")) {
      const shortlist = findConflicts(atoms, claimed);
      let found: Array<{ summary: string; rows: AtomRow[] }> = [];
      if (shortlist.length && !dry && needModel("conflict")) {
        const r = await adjudicateConflicts(model as ModelProvider, shortlist, timeoutMs, deps.signal);
        if (r.error) summary.errors.push(`conflict:${r.error}`);
        found = r.found;
      }
      summary.found.conflict = found.length;
      for (const f of found) {
        const ids = f.rows.map((r) => r.assertion_id);
        proposals.push({
          kind: "conflict", inputIds: ids, inputHash: digestOf(ids),
          rationale: "Two facts that cannot both be true. Not resolved here: the protocol resolves by authority, not recency. " + f.summary,
          payload: {
            summary: f.summary, assertions: ids,
            sides: f.rows.map((r) => ({ assertion: r.assertion_id, event_date: r.event_date, authority_rank: r.authority_rank,
              confidence: r.confidence, source_kind: r.source_kind, content: r.content.trim() })),
          },
        });
      }
    }
  }

  if (kinds.has("staleness")) {
    const stale = findStale(atoms, settings.staleDays, deps.now?.() ?? new Date());
    summary.found.staleness = stale.length;
    for (const { age, row } of stale) {
      proposals.push({
        kind: "staleness", inputIds: [row.assertion_id], inputHash: digestOf([row.assertion_id], `stale:${row.last_confirmed?.toISOString() ?? ""}`),
        rationale: `On a ${row.volatility} clock and unconfirmed for ${age} days, so an agent will quote it as current. Confirm it, correct it, or retire it.`,
        payload: { summary: `A ${row.volatility} fact, last confirmed ${age} days ago: ${clip(row.content, 280)}`,
          assertions: [row.assertion_id], age_days: age, volatility: row.volatility, entity_name: row.entity_name },
      });
    }
  }

  if (kinds.has("relationship")) {
    const unfiled = findUnfiled(atoms, entities);
    summary.found.relationship = unfiled.length;
    for (const { named, row } of unfiled) {
      proposals.push({
        kind: "relationship", inputIds: [row.assertion_id], inputHash: digestOf([row.assertion_id], named.join("|")),
        rationale: `Unfiled fact naming ${named.join(" and ")}. Which one owns it? Filing it makes it retrievable in that entity's sessions.`,
        payload: { summary: `Names ${named.join(" and ")} and is filed under neither: ${clip(row.content, 280)}`,
          assertions: [row.assertion_id], candidates: named },
      });
    }
  }

  const homes = placements(atoms);
  if (kinds.has("dossier")) {
    let found = 0;
    for (const entity of entities.sort((a, b) => a.localeCompare(b))) {
      if (deps.signal?.aborted) break;
      const rows = atoms.filter((r) => r.entity_name === entity || false)
        .sort((a, b) => b.recorded_at.getTime() - a.recorded_at.getTime()).slice(0, MAX_DOSSIER_ATOMS);
      if (rows.length < settings.minAtoms) continue;
      const house = homes.get(entity);
      if (!house) continue; // Filed in more than one house, or none: never guess.
      const kindsSeen = new Set(rows.map((r) => r.entity_kind).filter(Boolean));
      if (kindsSeen.size > 1) continue; // Two entities share this name; the payload could not say which.
      found++;
      const hash = dossierInputHash(rows);
      if (!dry && await alreadyProposed(db, creds, "dossier", hash)) {
        summary.unchanged++;
        continue;
      }
      if (dry) {
        proposals.push({ kind: "dossier", inputIds: rows.map((r) => r.assertion_id), inputHash: hash,
          rationale: `Would regenerate the brief on ${entity} from ${rows.length} current facts.`, payload: { entity_name: entity } });
        continue;
      }
      if (!needModel("dossier")) break;
      const res = await (model as ModelProvider).complete(
        DOSSIER_PROMPT.replace("{entity}", entity).replace("{facts}", renderFacts(rows)), { timeoutMs, signal: deps.signal });
      if (res.error !== undefined) {
        summary.errors.push(`dossier:${res.error}`);
        if (res.error.startsWith("provider:")) break;
        continue;
      }
      let text = res.text;
      const heading = text.indexOf("## ");
      if (heading > 0) text = text.slice(heading);
      text = text.replace(/\n{3,}/g, "\n\n").trim();
      if (text.length < 80) {
        summary.errors.push("dossier:generator_returned_nothing_usable");
        continue;
      }
      const latest = rows.map((r) => r.event_date).filter((d): d is string => Boolean(d)).sort().pop()
        ?? new Date().toISOString().slice(0, 10);
      const entityKind = [...kindsSeen][0] ?? null;
      proposals.push({
        kind: "dossier", inputIds: rows.map((r) => r.assertion_id), inputHash: hash,
        rationale: `Regenerated from ${rows.length} current facts on ${entity}. Applying it supersedes the previous brief.`,
        payload: {
          content: text, canonical_ref: `dossier/${slug(entity)}`, event_date: latest, house_slug: house,
          entity_name: entity, ...(entityKind ? { entity_kind: entityKind } : {}),
          relation: mostCommon(rows.map((r) => r.relation)) ?? "internal",
          lifecycle: mostCommon(rows.map((r) => r.lifecycle)) ?? "active",
          domain: "relationship", assertion_type: "state", volatility: "slow", sensitivity: "internal",
        },
      });
    }
    summary.found.dossier = found;
  }

  if (kinds.has("pattern")) {
    const scope = settings.patternScope;
    const groups = new Map<string, AtomRow[]>();
    for (const entity of entities) {
      if (scope && entity === scope.entity) continue;
      const rows = atoms.filter((r) => r.entity_name === entity && BUSINESS_DOMAINS.has(r.domain));
      if (rows.length >= 3) groups.set(entity, rows);
    }
    if (!scope) summary.skipped.pattern = "dream.patternScope is not set (the entity and house patterns are filed under)";
    else if (groups.size < 2) summary.skipped.pattern = "fewer than two entities have enough business facts";
    else if (!dry && await openCount(db, creds, "pattern") > 0) summary.skipped.pattern = "patterns are already waiting for review";
    else if (!dry && needModel("pattern")) {
      const corpus = [...groups].map(([name, rows]) => `### ${name}\n${renderFacts(rows)}`).join("\n\n");
      const res = await (model as ModelProvider).complete(
        PATTERN_PROMPT.replace("{max}", String(settings.maxPatterns)).replace("{corpus}", corpus), { timeoutMs, signal: deps.signal });
      if (res.error !== undefined) summary.errors.push(`pattern:${res.error}`);
      else {
        const start = res.text.indexOf("[");
        let items: unknown[] = [];
        try {
          const parsed = JSON.parse(res.text.slice(start, res.text.lastIndexOf("]") + 1));
          if (Array.isArray(parsed)) items = parsed;
        } catch {
          summary.errors.push("pattern:unparseable");
        }
        const forbidden = [...entities, ...cat.houses.filter((h) => h !== "unassigned")];
        let found = 0;
        for (const item of items.slice(0, settings.maxPatterns)) {
          if (!item || typeof item !== "object") continue;
          const c = item as Record<string, unknown>;
          const ok = admissible(c, groups, forbidden);
          if ("why" in ok) continue;
          found++;
          const ids = ok.entities.flatMap((e) => (groups.get(e) ?? []).map((r) => r.assertion_id));
          const evidence = String(c.evidence ?? "").trim().slice(0, 600);
          const doubt = String(c.confidence ?? "").trim().slice(0, 300);
          proposals.push({
            kind: "pattern", inputIds: ids, inputHash: crypto.createHash("sha256").update(ok.text).digest(),
            rationale: `Evidence from ${ok.entities.length} organizations (${ok.entities.join(", ")}). ${evidence}`
              + (doubt ? ` Might be wrong because: ${doubt}` : ""),
            payload: {
              content: ok.text, canonical_ref: "pattern/" + crypto.createHash("sha256").update(ok.text).digest("hex").slice(0, 12),
              event_date: (deps.now?.() ?? new Date()).toISOString().slice(0, 10), house_slug: scope.house,
              entity_name: scope.entity, ...(scope.entityKind ? { entity_kind: scope.entityKind } : {}),
              relation: "internal", lifecycle: "active", domain: "positioning", assertion_type: "attribute",
              volatility: "slow", sensitivity: "internal",
            },
          });
        }
        summary.found.pattern = found;
      }
    }
  }

  // Record, capped per kind and skipped while that kind's queue is full.
  const byKind = new Map<DreamKind, Proposal[]>();
  for (const p of proposals) byKind.set(p.kind, [...(byKind.get(p.kind) ?? []), p]);
  for (const [kind, list] of byKind) {
    if (dry) {
      for (const p of list.slice(0, settings.maxPerKind)) deps.onPreview?.(p);
      summary.proposed[kind] = Math.min(list.length, settings.maxPerKind);
      continue;
    }
    const waiting = await openCount(db, creds, kind);
    if (waiting >= settings.queueCeiling) {
      summary.skipped[kind] = `${waiting} already waiting for review`;
      continue;
    }
    const room = Math.min(settings.maxPerKind, settings.queueCeiling - waiting);
    let made = 0;
    for (const p of list) {
      if (made >= room || deps.signal?.aborted) break;
      try {
        const run = await openRuns(db, creds, kind, atoms, runs);
        const res = await db.query(
          `select proposal_id::text, created from memory.record_dream_proposal($1, $2, $3::uuid, $4, $5::uuid[], $6, $7, $8::jsonb)`,
          [creds.credential, creds.audience, run, kind, p.inputIds, p.inputHash, p.rationale, JSON.stringify(p.payload)]);
        if (res.rows[0]?.created) made++;
        else summary.unchanged++;
      } catch (err) {
        const code = (err as { code?: string }).code;
        // A refusal for one finding must not end the pass; an outage must.
        if (!code || /^(08|57)/.test(code)) throw err;
        summary.errors.push(`${kind}:refused:${code}`);
      }
    }
    summary.proposed[kind] = made;
  }

  for (const run of runs.values()) {
    await db.query("select memory.complete_dream_run($1, $2, $3::uuid, $4, $5)",
      [creds.credential, creds.audience, run, summary.errors.length ? "failed" : "completed",
        summary.errors.length ? summary.errors.join("; ").slice(0, 500) : null]);
  }
  summary.runs = runs.size;

  summary.merge_hook = await applyApprovedDuplicateMerges(db, creds, settings, deps);
  return summary;
}

/**
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │ HOOK POINT: apply approved duplicate merges.                          │
 * │                                                                      │
 * │ An approved duplicate proposal should retire its redundant copies    │
 * │ through `memory.apply_dream_merge(credential, audience, proposal_id)`,│
 * │ which keeps every retired copy and records what it changed so the    │
 * │ merge can be reverted. That function is being ported into the schema │
 * │ separately and does not exist in 0001-0007, so this does nothing yet.│
 * │                                                                      │
 * │ When it lands: list approved duplicate proposals                      │
 * │ (list_dream_proposals(..., 'approved', 'duplicate', ...)), recheck   │
 * │ that every member is still current and in one scope, and call the    │
 * │ merge once per proposal in its own transaction, under the review     │
 * │ binding. Gate it on `dream.applyApprovedMerges`. Never merge an open  │
 * │ (unreviewed) proposal: in the open-source default nothing applies     │
 * │ without a person's approval.                                          │
 * └──────────────────────────────────────────────────────────────────────┘
 */
export async function applyApprovedDuplicateMerges(_db: Queryable, _creds: Creds, settings: WorkerSettings["dream"], _deps: DreamDeps): Promise<string> {
  return settings.applyApprovedMerges ? "not_available: the schema has no apply_dream_merge yet" : "off";
}
