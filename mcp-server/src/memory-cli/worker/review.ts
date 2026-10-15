/**
 * `mycobrain-memory review list|approve|reject`: the human end of Dream.
 *
 * Runs under the review binding (`dream.reviewBinding`, default "review"),
 * which must hold `admin`. The proposing binding does not, so an agent cannot
 * invent a pattern and wave it through.
 *
 * Approving a dossier or a pattern records the review and writes the derived
 * record in one transaction, so a proposal is never left approved but
 * unwritten. What lands is the proposed payload, byte for byte (the gateway
 * takes no content at apply time), at authority 1 with attestation "derived",
 * below every fact it was built from. Approving any other kind records the
 * decision only: conflicts, staleness and relationship findings are a reading
 * list, and an approved duplicate is merged by the worker once the schema
 * provides the merge function (see the hook point in dream.ts).
 */
import { intFlag, parseArgs, UsageError } from "../args.js";
import { loadConfig } from "../config.js";
import { connect, EXIT, resolveSession, type Io } from "../context.js";
import type { DbHandle } from "../db.js";
import { clip } from "../render.js";
import { DREAM_KINDS, workerSettings } from "./settings.js";

export interface ProposalRow {
  proposal_id: string;
  proposal_kind: string;
  status: string;
  rationale: string;
  proposed_payload: Record<string, unknown>;
  input_count: number;
  created_at: Date;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  applied_assertion_id: string | null;
}

const STATUSES = ["open", "approved", "rejected", "applied"];

export async function listProposals(db: DbHandle, cred: string, aud: string, status: string | null, kind: string | null, limit: number):
  Promise<ProposalRow[]> {
  const res = await db.query(
    `select proposal_id::text, proposal_kind::text, status::text, rationale, proposed_payload, input_count, created_at,
            reviewed_by, reviewed_at, applied_assertion_id::text
       from memory.list_dream_proposals($1, $2, $3::memory.dream_proposal_status, $4::memory.dream_proposal_kind, $5)`,
    [cred, aud, status, kind, limit]);
  return res.rows as ProposalRow[];
}

function describe(p: ProposalRow): string[] {
  const lines = [`${p.proposal_id.slice(0, 8)}  [${p.proposal_kind}] ${p.status}  ${p.created_at.toISOString().slice(0, 10)}  (${p.input_count} input${p.input_count === 1 ? "" : "s"})`];
  lines.push(`    ${clip(p.rationale, 320)}`);
  const payload = p.proposed_payload ?? {};
  if (p.proposal_kind === "dossier" || p.proposal_kind === "pattern") {
    lines.push(`    writes: ${clip(String(payload.content ?? ""), 400)}`);
  } else if (p.proposal_kind === "duplicate") {
    const n = Array.isArray(payload.redundant) ? payload.redundant.length : 0;
    lines.push(`    on approval: retires ${n} cop${n === 1 ? "y" : "ies"} once the merge step is available`);
  } else if (typeof payload.summary === "string") {
    lines.push(`    ${clip(payload.summary, 320)}`);
  }
  return lines;
}

async function findOpen(db: DbHandle, cred: string, aud: string, idOrPrefix: string): Promise<ProposalRow> {
  const want = idOrPrefix.trim().toLowerCase();
  if (want.length < 6) throw new UsageError("give the proposal id, or at least its first 6 characters");
  const open = await listProposals(db, cred, aud, "open", null, 200);
  const hits = open.filter((p) => p.proposal_id.startsWith(want));
  if (hits.length === 1) return hits[0];
  if (hits.length > 1) throw new UsageError(`${want} matches ${hits.length} open proposals; give more of the id`);
  throw new UsageError(`no open proposal ${want}; \`mycobrain-memory review list\` shows what is waiting`);
}

export async function cmdReview(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: ["as", "kind", "status", "limit", "format", "note", "reviewer"] });
  const [action, id] = a.positionals;
  if (!action || !["list", "approve", "reject"].includes(action)) {
    throw new UsageError("review needs: list [--kind k] [--status s] | approve <id> [--note text] | reject <id> --note text");
  }
  const cfg = loadConfig(io.env);
  const settings = workerSettings(io.env, cfg);
  const s = resolveSession(io, a.flags.as ?? settings.dream.reviewBinding);
  const db = await connect(io, s, "cli");
  const { credential, audience } = s.creds;
  try {
    if (action === "list") {
      const kind = a.flags.kind ?? null;
      if (kind && !(DREAM_KINDS as readonly string[]).includes(kind)) throw new UsageError(`--kind must be one of: ${DREAM_KINDS.join(", ")}`);
      const status = a.flags.status ?? "open";
      if (status !== "all" && !STATUSES.includes(status)) throw new UsageError(`--status must be one of: ${STATUSES.join(", ")}, all`);
      const rows = await listProposals(db, credential, audience, status === "all" ? null : status, kind, intFlag(a, "limit", 50, 1, 200));
      if (a.flags.format === "json") {
        io.out(JSON.stringify(rows.map((p) => ({ ...p, created_at: p.created_at.toISOString(), reviewed_at: p.reviewed_at?.toISOString() ?? null })), null, 2));
        return EXIT.OK;
      }
      if (!rows.length) {
        io.out(status === "open" ? "Nothing waiting for review." : "No proposals match.");
        return EXIT.OK;
      }
      for (const p of rows) io.out(describe(p).join("\n") + "\n");
      io.out("Approve with `mycobrain-memory review approve <id>`; reject with `mycobrain-memory review reject <id> --note \"why\"`.");
      return EXIT.OK;
    }

    if (!id) throw new UsageError(`review ${action} needs a proposal id`);
    const note = a.flags.note ?? null;
    if (action === "reject" && !note?.trim()) throw new UsageError("review reject needs --note saying why; the note stays on record");
    const p = await findOpen(db, credential, audience, id);
    const decision = action === "approve" ? "approved" : "rejected";
    const writes = decision === "approved" && (p.proposal_kind === "dossier" || p.proposal_kind === "pattern");
    const result: Record<string, unknown> = { proposal: p.proposal_id, kind: p.proposal_kind, decision };
    await db.query("begin");
    try {
      await db.query("select memory.review_dream_proposal($1, $2, $3::uuid, $4::memory.dream_proposal_status, $5, $6)",
        [credential, audience, p.proposal_id, decision, a.flags.reviewer ?? null, note]);
      if (writes) {
        const applied = await db.query(
          "select assertion_id::text, superseded_assertion_id::text, created from memory.apply_dream_proposal($1, $2, $3::uuid)",
          [credential, audience, p.proposal_id]);
        const row = applied.rows[0] ?? {};
        Object.assign(result, { assertion_id: row.assertion_id ?? null, superseded: row.superseded_assertion_id ?? null, written: Boolean(row.created) });
      } else if (decision === "approved" && p.proposal_kind === "duplicate") {
        result.merge = "pending: the worker merges approved duplicates once the schema provides apply_dream_merge";
      } else if (decision === "approved") {
        result.note = "recorded; this kind is advisory and changes nothing in the store";
      }
      await db.query("commit");
    } catch (err) {
      await db.query("rollback").catch(() => undefined);
      throw err;
    }
    io.out(JSON.stringify(result));
    return EXIT.OK;
  } finally {
    await db.close();
  }
}
