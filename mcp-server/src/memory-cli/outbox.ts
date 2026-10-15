/**
 * The outbox: a durable local hand-off for writes made while the store is
 * unreachable.
 *
 * Without it, a write made while the database was down simply failed and
 * nothing held it, so "memory stopped working, then it was fine again" also
 * meant some saves were gone. The contract:
 *
 * - The validated request is persisted BEFORE the first network attempt,
 *   frozen: timestamps, classification, supersedes target, trace and
 *   idempotency key. A retry replays those exact values, so a write that
 *   committed but whose acknowledgement was lost comes back created=false,
 *   never as a second copy.
 * - Repeating an operation already in the outbox must carry the same semantic
 *   payload. A changed house, entity, sensitivity or other classification is a
 *   conflict, reported as such.
 * - Only the binding name is stored. Credentials are looked up at send time.
 * - Outcomes are never blurred: committed, queued locally, needs review,
 *   conflict. A transport failure stays pending; a store rejection is held for
 *   review and never retried into success.
 * - Writes to one canonical_ref are delivered in the order they were made; a
 *   held operation blocks later operations on the same ref, others proceed.
 * - Rows are claimed one at a time under a lease, and a result is only applied
 *   by the lease holder.
 * - Nothing is deleted. A reviewed held write is marked dismissed with a note.
 *
 * Storage is one JSON file per operation under <stateDir>/outbox/ops, so the
 * package needs no native database driver.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir, withLock, writeAtomic } from "./files.js";
import type { WriteRequest } from "./gateway.js";

export type OpStatus = "pending" | "committed" | "needs_review" | "dismissed";

export interface OutboxOp {
  seq: number;
  opKey: string;
  binding: string;
  canonicalRef: string;
  request: WriteRequest;
  eventDateGiven: boolean;
  semanticDigest: string;
  status: OpStatus;
  attempts: number;
  lastError: string | null;
  errorKind: "transport" | "credentials" | "rejected" | null;
  createdAt: string;
  updatedAt: string;
  leaseOwner: string | null;
  leaseUntil: number | null;
  assertionId: string | null;
  receiptId: string | null;
  created: boolean | null;
  dispositionNote: string | null;
  disposedAt: string | null;
}

export class OutboxUnavailable extends Error {}

const NON_SEMANTIC: Array<keyof WriteRequest> = ["recorded_at", "trace"];

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  const obj = value as Record<string, unknown>;
  return "{" + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ":" + stableJson(obj[k])).join(",") + "}";
}

/**
 * What the fact says and how it is classified, without arrival details.
 * effective_from is semantic only when an event date was given; otherwise it
 * is the arrival time and event_date already carries the meaning.
 */
export function semanticDigest(request: WriteRequest, eventDateGiven: boolean): string {
  const payload: Record<string, unknown> = { ...request };
  for (const key of NON_SEMANTIC) delete payload[key];
  if (!eventDateGiven) delete payload.effective_from;
  return crypto.createHash("sha256").update(stableJson(payload)).digest("hex");
}

export function opKeyFor(binding: string, request: WriteRequest, eventDateGiven: boolean): string {
  return crypto.createHash("sha256").update(JSON.stringify([
    binding, request.idem, request.canonical_ref, request.source_ref,
    eventDateGiven ? request.event_date : null, request.supersedes,
  ])).digest("hex");
}

export function newOwner(): string {
  return `${process.pid}-${crypto.randomBytes(6).toString("hex")}`;
}

export class Outbox {
  readonly dir: string;
  private readonly opsDir: string;
  private readonly leaseMs: number;

  constructor(stateDirectory: string, opts: { leaseMs?: number } = {}) {
    this.dir = path.join(stateDirectory, "outbox");
    this.opsDir = path.join(this.dir, "ops");
    this.leaseMs = opts.leaseMs ?? 120_000;
    try {
      ensurePrivateDir(this.opsDir);
      fs.accessSync(this.opsDir, fs.constants.W_OK);
    } catch (err) {
      throw new OutboxUnavailable(`${(err as Error).message}`);
    }
  }

  private file(opKey: string): string {
    return path.join(this.opsDir, `${opKey}.json`);
  }

  private locked<T>(fn: () => T): T {
    try {
      return withLock(path.join(this.dir, "outbox"), fn);
    } catch (err) {
      if (err instanceof OutboxUnavailable) throw err;
      throw new OutboxUnavailable((err as Error).message);
    }
  }

  private read(opKey: string): OutboxOp | null {
    try {
      return JSON.parse(fs.readFileSync(this.file(opKey), "utf8")) as OutboxOp;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new OutboxUnavailable(`outbox entry ${opKey} is unreadable: ${(err as Error).message}`);
    }
  }

  private save(op: OutboxOp): void {
    writeAtomic(this.file(op.opKey), JSON.stringify(op, null, 2) + "\n");
  }

  /** Every operation, oldest first. */
  all(): OutboxOp[] {
    const ops: OutboxOp[] = [];
    for (const name of fs.readdirSync(this.opsDir)) {
      if (!name.endsWith(".json")) continue;
      const op = this.read(name.slice(0, -5));
      if (op) ops.push(op);
    }
    return ops.sort((a, b) => a.seq - b.seq);
  }

  private nextSeq(): number {
    const counter = path.join(this.dir, "seq");
    let n = 0;
    try {
      n = Number(fs.readFileSync(counter, "utf8").trim()) || 0;
    } catch {
      n = this.all().reduce((max, op) => Math.max(max, op.seq), 0);
    }
    writeAtomic(counter, String(n + 1));
    return n + 1;
  }

  /**
   * Persist a frozen request and lease it to `owner` for its first attempt.
   * An existing op with the same semantic payload is returned unchanged; a
   * different payload is a conflict and nothing is written.
   */
  enqueue(binding: string, request: WriteRequest, eventDateGiven: boolean, owner: string):
    { op: OutboxOp; existing: OpStatus | null; conflict: boolean } {
    const opKey = opKeyFor(binding, request, eventDateGiven);
    const digest = semanticDigest(request, eventDateGiven);
    return this.locked(() => {
      const prior = this.read(opKey);
      if (prior) {
        const conflict = semanticDigest(prior.request, prior.eventDateGiven) !== digest;
        return { op: prior, existing: prior.status, conflict };
      }
      const now = new Date().toISOString();
      const op: OutboxOp = {
        seq: this.nextSeq(), opKey, binding, canonicalRef: request.canonical_ref, request, eventDateGiven,
        semanticDigest: digest, status: "pending", attempts: 0, lastError: null, errorKind: null,
        createdAt: now, updatedAt: now, leaseOwner: owner, leaseUntil: Date.now() + this.leaseMs,
        assertionId: null, receiptId: null, created: null, dispositionNote: null, disposedAt: null,
      };
      this.save(op);
      return { op, existing: null, conflict: false };
    });
  }

  /** An older write to the same ref has not landed; sending this one now would reorder them. */
  hasEarlier(op: OutboxOp): boolean {
    return this.all().some((o) => o.canonicalRef === op.canonicalRef && o.seq < op.seq
      && (o.status === "pending" || o.status === "needs_review"));
  }

  /** Lease the next deliverable op, honoring per-ref order. One op only. */
  claimNext(owner: string, excludeBindings: Set<string> = new Set()): OutboxOp | null {
    return this.locked(() => {
      const now = Date.now();
      const ops = this.all();
      const blocked = new Set(ops.filter((o) => o.status === "needs_review").map((o) => o.canonicalRef));
      const busy = new Set(ops.filter((o) => o.status === "pending" && (o.leaseUntil ?? 0) > now)
        .map((o) => o.canonicalRef));
      const seen = new Set<string>();
      for (const op of ops) {
        if (op.status !== "pending") continue;
        const ref = op.canonicalRef;
        if (blocked.has(ref) || busy.has(ref) || seen.has(ref) || excludeBindings.has(op.binding)) {
          seen.add(ref);
          continue;
        }
        op.leaseOwner = owner;
        op.leaseUntil = now + this.leaseMs;
        this.save(op);
        return op;
      }
      return null;
    });
  }

  /** Apply a result only if `owner` still holds a live lease on a pending op. */
  private finish(opKey: string, owner: string, apply: (op: OutboxOp) => void): boolean {
    return this.locked(() => {
      const op = this.read(opKey);
      if (!op || op.status !== "pending" || op.leaseOwner !== owner) return false;
      apply(op);
      op.attempts += 1;
      op.updatedAt = new Date().toISOString();
      this.save(op);
      return true;
    });
  }

  markCommitted(opKey: string, owner: string, r: { assertion_id: string; receipt_id: string | null; created: boolean }): boolean {
    return this.finish(opKey, owner, (op) => {
      op.status = "committed";
      op.assertionId = r.assertion_id;
      op.receiptId = r.receipt_id;
      op.created = r.created;
      op.leaseUntil = null;
      op.lastError = null;
      op.errorKind = null;
    });
  }

  markRetry(opKey: string, owner: string, error: string, kind: "transport" | "credentials"): boolean {
    return this.finish(opKey, owner, (op) => {
      op.lastError = error.slice(0, 300);
      op.errorKind = kind;
      op.leaseUntil = 0;
    });
  }

  markNeedsReview(opKey: string, owner: string, error: string): boolean {
    return this.finish(opKey, owner, (op) => {
      op.status = "needs_review";
      op.lastError = error.slice(0, 300);
      op.errorKind = "rejected";
      op.leaseUntil = null;
    });
  }

  release(opKey: string, owner: string): void {
    this.locked(() => {
      const op = this.read(opKey);
      if (op && op.status === "pending" && op.leaseOwner === owner) {
        op.leaseUntil = 0;
        this.save(op);
      }
    });
  }

  /** The store refused the live first attempt and the caller saw it: keep it as evidence, out of the delivery path. */
  discardFirstAttempt(opKey: string, owner: string, error: string): void {
    this.locked(() => {
      const op = this.read(opKey);
      if (op && op.status === "pending" && op.leaseOwner === owner) {
        op.status = "dismissed";
        op.lastError = error.slice(0, 300);
        op.errorKind = "rejected";
        op.dispositionNote = "rejected on first attempt; reported to caller";
        op.disposedAt = new Date().toISOString();
        op.leaseUntil = null;
        this.save(op);
      }
    });
  }

  /** Dismiss a held write after a person has reviewed it. The request is kept. */
  dismiss(seq: number, note: string): boolean {
    return this.locked(() => {
      const op = this.all().find((o) => o.seq === seq);
      if (!op || op.status !== "needs_review") return false;
      op.status = "dismissed";
      op.dispositionNote = note;
      op.disposedAt = new Date().toISOString();
      this.save(op);
      return true;
    });
  }

  status(): Record<string, unknown> {
    const ops = this.all();
    const now = Date.now();
    const count = (s: OpStatus) => ops.filter((o) => o.status === s).length;
    const pending = ops.filter((o) => o.status === "pending");
    const oldest = pending.length ? Math.min(...pending.map((o) => Date.parse(o.createdAt))) : null;
    return {
      pending: pending.length,
      pending_leased: pending.filter((o) => (o.leaseUntil ?? 0) > now).length,
      committed: count("committed"),
      needs_review: count("needs_review"),
      dismissed: count("dismissed"),
      oldest_pending_age_seconds: oldest ? Math.round((now - oldest) / 1000) : null,
      path: this.dir,
    };
  }
}
