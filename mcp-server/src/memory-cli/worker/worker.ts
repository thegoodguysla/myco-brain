/**
 * `mycobrain-memory worker`: one background process for everything memory
 * does on its own.
 *
 *   outbox    deliver writes saved while the store was unreachable   every 2 min
 *   harvest   read finished sessions, write what they learned        every 5 min
 *   embed     give new facts a vector for meaning-based recall       every 10 min
 *   dream     propose merges, conflicts, briefs and patterns         daily, OFF by default
 *   backup    pg_dump the memory schema with rotation                daily, OFF by default
 *
 * One process with one lock replaces a set of separately scheduled jobs: one
 * thing to install, one log to read, and no two copies of a job racing each
 * other over the same queue.
 *
 * Behavior that matters:
 * - Single instance. A second worker exits at once rather than double-run.
 * - Fail soft. A task that cannot reach the store backs off (doubling, capped
 *   at `worker.maxBackoffSeconds`) and the others carry on.
 * - Clean stop. SIGTERM or SIGINT finishes the item in hand, releases the lock
 *   and exits 0, so launchd and systemd never see a crash on shutdown.
 * - Content-free logs. The log records task names, counts, durations and error
 *   kinds. It never records fact text, transcript text or model output.
 */
import fs from "node:fs";
import path from "node:path";
import { parseArgs, UsageError } from "../args.js";
import { harvestQueuePath, loadConfig, type Env, type MemoryConfig } from "../config.js";
import { connect, EXIT, mergeCatalog, resolveSession, type Io } from "../context.js";
import { drainOutboxSummary } from "../commands.js";
import { isTransportError, redactError } from "../db.js";
import { ensurePrivateDir, writeAtomic } from "../files.js";
import { loadCatalog } from "../gateway.js";
import { Outbox } from "../outbox.js";
import { runBackup } from "./backup.js";
import { makeEmbedder, runEmbed, type Embedder } from "./backfill.js";
import { runDream, type Proposal } from "./dream.js";
import { queueDepth, runHarvest } from "./harvest.js";
import { fileSink, makeLogger, type LogFields, type Logger } from "./log.js";
import { selectProvider, type ModelProvider, type Runner } from "./model.js";
import { DREAM_KINDS, TASKS, workerSettings, type DreamKind, type TaskName, type WorkerSettings } from "./settings.js";

// ── single-instance lock ───────────────────────────────────────────────────

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function lockDir(dir: string): string {
  return path.join(dir, "worker.lock");
}

/** Take the worker lock for the life of the process, or return the pid that holds it. */
export function acquireWorkerLock(dir: string, pid = process.pid): { ok: true; release: () => void } | { ok: false; holder: number | null } {
  ensurePrivateDir(dir);
  const lock = lockDir(dir);
  for (let i = 0; i < 2; i++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, "pid"), String(pid), { mode: 0o600 });
      return {
        ok: true,
        release: () => {
          try {
            if (fs.readFileSync(path.join(lock, "pid"), "utf8").trim() === String(pid)) fs.rmSync(lock, { recursive: true, force: true });
          } catch {
            // already gone
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let holder: number | null = null;
      try {
        holder = Number(fs.readFileSync(path.join(lock, "pid"), "utf8").trim()) || null;
      } catch {
        holder = null;
      }
      // A lock whose owner is gone (killed, rebooted) is broken; a lock with no
      // pid yet is either being taken this instant or was abandoned mid-take.
      const age = (() => {
        try {
          return Date.now() - fs.statSync(lock).mtimeMs;
        } catch {
          return 0;
        }
      })();
      if ((holder && !alive(holder)) || (!holder && age > 10_000)) {
        fs.rmSync(lock, { recursive: true, force: true });
        continue;
      }
      return { ok: false, holder };
    }
  }
  return { ok: false, holder: null };
}

// ── state file ─────────────────────────────────────────────────────────────

export interface TaskState {
  last_run_at: string | null;
  last_ok_at: string | null;
  last_outcome: "ok" | "error" | "skipped" | "disabled" | null;
  last_error: string | null;
  last_duration_ms: number | null;
  consecutive_failures: number;
  next_run_at: string | null;
  last_counts: Record<string, number>;
}

export interface WorkerState {
  pid: number | null;
  started_at: string | null;
  heartbeat_at: string | null;
  tasks: Partial<Record<TaskName, TaskState>>;
}

export function statePath(dir: string): string {
  return path.join(dir, "worker-state.json");
}

export function readState(dir: string): WorkerState {
  try {
    return JSON.parse(fs.readFileSync(statePath(dir), "utf8")) as WorkerState;
  } catch {
    return { pid: null, started_at: null, heartbeat_at: null, tasks: {} };
  }
}

function saveState(dir: string, state: WorkerState): void {
  try {
    writeAtomic(statePath(dir), JSON.stringify(state, null, 2) + "\n");
  } catch {
    // A state file is a report; failing to write it must not stop the work.
  }
}

/** Numbers only, for the state file and the log. */
function counts(obj: object): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "number") out[k] = v;
    else if (typeof v === "boolean") out[k] = v ? 1 : 0;
    else if (v && typeof v === "object" && !Array.isArray(v)) {
      for (const [k2, v2] of Object.entries(v)) if (typeof v2 === "number") out[`${k}.${k2}`] = v2;
    }
  }
  return out;
}

// ── tasks ──────────────────────────────────────────────────────────────────

export interface WorkerDeps {
  /** Overrides the configured harvest model (tests pass a fake). */
  harvestModel?: ModelProvider | null;
  dreamModel?: ModelProvider | null;
  embedder?: Embedder | null;
  runner?: Runner;
  log?: Logger;
  now?: () => Date;
}

export interface TaskResult {
  outcome: "ok" | "error" | "skipped" | "disabled";
  /** The store could not be reached: back off. */
  transport: boolean;
  error: string | null;
  counts: Record<string, number>;
}

function result(outcome: TaskResult["outcome"], c: object = {}, error: string | null = null, transport = false): TaskResult {
  return { outcome, transport, error, counts: counts(c) };
}

function harvestModel(io: Io, s: WorkerSettings, deps: WorkerDeps): ModelProvider | null {
  if (deps.harvestModel !== undefined) return deps.harvestModel;
  return selectProvider({ ...s.harvest }, { env: io.env, runner: deps.runner, fetchImpl: io.fetchImpl, workDir: modelWorkDir(s) });
}

function dreamModel(io: Io, s: WorkerSettings, deps: WorkerDeps): ModelProvider | null {
  if (deps.dreamModel !== undefined) return deps.dreamModel;
  return selectProvider({ ...s.dream }, { env: io.env, runner: deps.runner, fetchImpl: io.fetchImpl, workDir: modelWorkDir(s) });
}

/** One stable empty directory for every model child, so a runtime's per-directory state is one folder, not one per run. */
export function modelWorkDir(s: WorkerSettings): string {
  return path.join(s.stateDir, "model-cwd");
}

async function taskOutbox(io: Io, cfg: MemoryConfig, s: WorkerSettings, signal: AbortSignal): Promise<TaskResult> {
  const box = new Outbox(s.stateDir);
  if (!box.status().pending) return result("skipped", { pending: 0 });
  const summary = await drainOutboxSummary(io, cfg, box, 500, 90, signal);
  const status = box.status() as { pending: number; needs_review: number };
  const c = { attempted: summary.attempted, committed: summary.committed, recovered_duplicates: summary.recovered_duplicates,
    needs_review: status.needs_review, pending: status.pending };
  if (summary.transport_error) return result("error", c, "store unreachable", true);
  if (Object.keys(summary.credential_errors).length) return result("error", c, "binding not configured");
  return result("ok", c);
}

async function taskHarvest(io: Io, s: WorkerSettings, deps: WorkerDeps, log: Logger, signal: AbortSignal): Promise<TaskResult> {
  const model = harvestModel(io, s, deps);
  const summary = await runHarvest(io, s, { model, log, signal, now: deps.now });
  if (summary.disabled) return result("disabled", { still_queued: summary.still_queued });
  const { provider_error: providerError, transport_error: transport, ...rest } = summary;
  if (transport) return result("error", rest, "store unreachable", true);
  if (providerError) return result("error", rest, providerError);
  return result(summary.errors || summary.quarantined ? "error" : "ok", rest, summary.errors || summary.quarantined ? "some sessions failed" : null);
}

async function taskEmbed(io: Io, s: WorkerSettings, deps: WorkerDeps, signal: AbortSignal): Promise<TaskResult> {
  const embedder = deps.embedder !== undefined ? deps.embedder : makeEmbedder(s.embed, io.env, io.fetchImpl);
  if (!embedder) return result("disabled");
  const session = resolveSession(io, s.embed.binding);
  const db = await connect(io, session, "cli");
  try {
    const summary = await runEmbed(db, session.creds, embedder, { batch: s.embed.batch, maxPerRun: s.embed.maxPerRun, signal });
    // An embedder that is down is skipped quietly: recall still works on words.
    return result(summary.skipped ? "skipped" : "ok", summary, summary.skipped);
  } finally {
    await db.close();
  }
}

async function taskDream(io: Io, cfg: MemoryConfig, s: WorkerSettings, deps: WorkerDeps, log: Logger, signal: AbortSignal,
  opts: { dryRun?: boolean; kinds?: DreamKind[]; onPreview?: (p: Proposal) => void } = {}): Promise<TaskResult> {
  const session = resolveSession(io, s.dream.binding);
  const db = await connect(io, session, "cli");
  try {
    const cat = mergeCatalog(await loadCatalog(db, session.creds, 2), cfg);
    const summary = await runDream(db, session.creds, s.dream, cat, {
      model: dreamModel(io, s, deps), log, signal, now: deps.now, onPreview: opts.onPreview,
    }, { dryRun: opts.dryRun, kinds: opts.kinds });
    const { errors, skipped, ...rest } = summary;
    return result(errors.length ? "error" : "ok", { ...rest, errors: errors.length, skipped: Object.keys(skipped).length },
      errors.length ? errors.map((e) => e.split(":").slice(0, 2).join(":")).join(",") : null);
  } finally {
    await db.close();
  }
}

async function taskBackup(io: Io, s: WorkerSettings): Promise<TaskResult> {
  const r = await runBackup(io.env, s.backup);
  if (r.outcome === "written") return result("ok", { bytes: r.bytes ?? 0, verified: Boolean(r.verified), kept: r.kept ?? 0, removed: r.removed ?? 0 });
  return result(r.outcome === "skipped" ? "skipped" : "error", {}, r.reason ?? null);
}

export function enabledTasks(s: WorkerSettings): TaskName[] {
  return TASKS.filter((t) => (t === "dream" ? s.dream.enabled : t === "backup" ? s.backup.enabled : true));
}

export async function runTask(task: TaskName, io: Io, cfg: MemoryConfig, s: WorkerSettings, deps: WorkerDeps, log: Logger,
  signal: AbortSignal): Promise<TaskResult> {
  try {
    switch (task) {
      case "outbox": return await taskOutbox(io, cfg, s, signal);
      case "harvest": return await taskHarvest(io, s, deps, log, signal);
      case "embed": return await taskEmbed(io, s, deps, signal);
      case "dream": return await taskDream(io, cfg, s, deps, log, signal);
      case "backup": return await taskBackup(io, s);
    }
  } catch (err) {
    const transport = isTransportError(err);
    // The error's class and first line, redacted. Store errors name functions
    // and SQLSTATEs, not content, but the log keeps only the kind regardless.
    const code = (err as { code?: string }).code;
    return result("error", {}, transport ? "store unreachable" : `${code ? `sqlstate ${code}: ` : ""}${redactError(err).slice(0, 100)}`, transport);
  }
}

// ── the loop ───────────────────────────────────────────────────────────────

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

export function backoffSeconds(interval: number, failures: number, max: number): number {
  if (failures <= 0) return interval;
  return Math.min(max, interval * 2 ** Math.min(failures, 10));
}

function makeLog(s: WorkerSettings, io: Io, deps: WorkerDeps): Logger {
  if (deps.log) return deps.log;
  return makeLogger(s.logFile === "-" ? (line) => io.err(line) : fileSink(s.logFile), { pid: process.pid });
}

export interface WorkerRunOptions {
  once: boolean;
  only: TaskName[] | null;
  signal: AbortSignal;
}

/** The worker itself. Returns the exit code. */
export async function runWorker(io: Io, opts: WorkerRunOptions, deps: WorkerDeps = {}): Promise<number> {
  const cfg = loadConfig(io.env);
  const s = workerSettings(io.env, cfg);
  const log = makeLog(s, io, deps);
  const lock = acquireWorkerLock(s.stateDir);
  if (!lock.ok) {
    io.err(`mycobrain-memory worker: another worker is already running${lock.holder ? ` (pid ${lock.holder})` : ""}; exiting.`);
    log.warn("worker.already_running", { holder: lock.holder });
    return opts.once ? EXIT.FAIL : EXIT.OK;
  }
  const tasks = opts.only ?? enabledTasks(s);
  const state = readState(s.stateDir);
  state.pid = process.pid;
  state.started_at = new Date().toISOString();
  state.heartbeat_at = state.started_at;
  const due = new Map<TaskName, number>();
  for (const t of tasks) due.set(t, Date.now());
  log.info("worker.start", { tasks: tasks.join(","), once: opts.once });
  let anyError = false;
  try {
    while (!opts.signal.aborted) {
      const now = Date.now();
      const ready = tasks.filter((t) => (due.get(t) ?? 0) <= now);
      for (const task of ready) {
        if (opts.signal.aborted) break;
        const started = Date.now();
        const r = await runTask(task, io, cfg, s, deps, log, opts.signal);
        const prev = state.tasks[task];
        const failures = r.outcome === "error" ? (prev?.consecutive_failures ?? 0) + 1 : 0;
        // Back off only when the store is unreachable; a task-level error
        // (a bad transcript, a model outage) waits its normal interval.
        const waitSeconds = r.transport ? backoffSeconds(s.intervals[task], failures, s.maxBackoffSeconds) : s.intervals[task];
        const next = Date.now() + waitSeconds * 1000;
        due.set(task, next);
        const at = new Date(started).toISOString();
        state.tasks[task] = {
          last_run_at: at,
          last_ok_at: r.outcome === "error" ? prev?.last_ok_at ?? null : at,
          last_outcome: r.outcome,
          last_error: r.error,
          last_duration_ms: Date.now() - started,
          consecutive_failures: failures,
          next_run_at: opts.once ? null : new Date(next).toISOString(),
          last_counts: r.counts,
        };
        state.heartbeat_at = new Date().toISOString();
        saveState(s.stateDir, state);
        const fields: LogFields = { task, outcome: r.outcome, ms: Date.now() - started, counts: r.counts };
        if (r.error) fields.error = r.error;
        if (r.transport) fields.backoff_seconds = waitSeconds;
        (r.outcome === "error" ? log.warn : log.info)("task.done", fields);
        if (r.outcome === "error") anyError = true;
        // A one-off run reports to the terminal too, not only to the log file.
        if (opts.once) io.out(onceLine(task, r));
      }
      if (opts.once) break;
      const nextDue = Math.min(...tasks.map((t) => due.get(t) ?? Date.now()));
      // Wake at least once a minute so the heartbeat stays fresh for `health`.
      await sleep(Math.max(1000, Math.min(nextDue - Date.now(), 60_000)), opts.signal);
      state.heartbeat_at = new Date().toISOString();
      saveState(s.stateDir, state);
    }
  } finally {
    state.pid = null;
    saveState(s.stateDir, state);
    lock.release();
    log.info("worker.stop", { reason: opts.signal.aborted ? "signal" : "done" });
  }
  return opts.once && anyError ? EXIT.FAIL : EXIT.OK;
}

/** `harvest: ok (harvested 1, skipped 2, skipped_too_short 1)`: counts and kinds, never content. */
export function onceLine(task: string, r: TaskResult): string {
  const counts = Object.entries(r.counts).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`);
  const detail = [...(r.error ? [r.error] : []), ...counts].join(", ");
  return `${task}: ${r.outcome}${detail ? ` (${detail})` : ""}`;
}

// ── commands ───────────────────────────────────────────────────────────────

function parseOnly(value: string | undefined): TaskName[] | null {
  if (!value) return null;
  const list = value.split(",").map((t) => t.trim()).filter(Boolean);
  for (const t of list) if (!(TASKS as readonly string[]).includes(t)) throw new UsageError(`--only takes ${TASKS.join(", ")}`);
  if (!list.length) throw new UsageError(`--only takes ${TASKS.join(", ")}`);
  return list as TaskName[];
}

export async function cmdWorker(io: Io, argv: string[], deps: WorkerDeps = {}): Promise<number> {
  const a = parseArgs(argv, { values: ["only"], switches: ["once"] });
  const only = parseOnly(a.flags.only);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    return await runWorker(io, { once: a.switches.has("once"), only, signal: controller.signal }, deps);
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

/** `mycobrain-memory dream [--dry-run] [--kind k]`: one Dream pass now, whatever the schedule. */
export async function cmdDream(io: Io, argv: string[], deps: WorkerDeps = {}): Promise<number> {
  const a = parseArgs(argv, { values: ["kind"], switches: ["dry-run"] });
  const kinds = a.flags.kind ? a.flags.kind.split(",").map((k) => k.trim()) : undefined;
  for (const k of kinds ?? []) if (!(DREAM_KINDS as readonly string[]).includes(k)) throw new UsageError(`--kind takes ${DREAM_KINDS.join(", ")}`);
  const cfg = loadConfig(io.env);
  const s = workerSettings(io.env, cfg);
  const log = makeLog(s, io, deps);
  const dryRun = a.switches.has("dry-run");
  if (!s.dream.enabled) io.err("Note: dream.enabled is false, so the worker does not run Dream on a schedule. This run is manual.");
  // Previews go to the terminal only, never to the log.
  const previews: string[] = [];
  let r: TaskResult;
  try {
    r = await taskDream(io, cfg, s, deps, log, new AbortController().signal, {
      dryRun, kinds: kinds as DreamKind[] | undefined,
      onPreview: (p) => previews.push(`[${p.kind}] ${p.rationale.slice(0, 300)}`),
    });
  } catch (err) {
    r = result("error", {}, isTransportError(err) ? "store unreachable" : redactError(err), isTransportError(err));
  }
  for (const line of previews) io.out(line);
  io.out(JSON.stringify({ outcome: r.outcome, dry_run: dryRun, ...r.counts, ...(r.error ? { error: r.error } : {}) }));
  return r.outcome === "error" ? EXIT.FAIL : EXIT.OK;
}

export async function cmdBackup(io: Io, argv: string[]): Promise<number> {
  parseArgs(argv, { values: [] });
  const cfg = loadConfig(io.env);
  const s = workerSettings(io.env, cfg);
  const r = await runBackup(io.env, s.backup);
  if (r.outcome === "skipped") io.err(`mycobrain-memory backup: skipped. ${r.reason}`);
  if (r.outcome === "failed") io.err(`mycobrain-memory backup: failed. ${r.reason}`);
  io.out(JSON.stringify(r));
  return r.outcome === "written" ? EXIT.OK : EXIT.FAIL;
}

/** Worker status for `health`: content-free. */
export function workerStatus(env: Env, cfg: MemoryConfig): Record<string, unknown> {
  const s = workerSettings(env, cfg);
  const state = readState(s.stateDir);
  let holder: number | null = null;
  try {
    holder = Number(fs.readFileSync(path.join(lockDir(s.stateDir), "pid"), "utf8").trim()) || null;
  } catch {
    holder = null;
  }
  const running = Boolean(holder && alive(holder));
  let outboxDepth: number | null = null;
  let outboxHeld: number | null = null;
  try {
    const st = new Outbox(s.stateDir).status() as { pending: number; needs_review: number };
    outboxDepth = st.pending;
    outboxHeld = st.needs_review;
  } catch {
    outboxDepth = null;
  }
  const tasks: Record<string, unknown> = {};
  for (const t of TASKS) {
    const ts = state.tasks[t];
    const enabled = enabledTasks(s).includes(t);
    tasks[t] = ts
      ? { enabled, last_run_at: ts.last_run_at, last_outcome: ts.last_outcome, last_error: ts.last_error,
        consecutive_failures: ts.consecutive_failures, next_run_at: ts.next_run_at, last_counts: ts.last_counts }
      : { enabled, last_run_at: null };
  }
  return {
    running,
    pid: running ? holder : null,
    heartbeat_at: state.heartbeat_at,
    harvest_queue_depth: queueDepth(harvestQueuePath(env, cfg)),
    outbox_depth: outboxDepth,
    outbox_held_for_review: outboxHeld,
    harvest_provider: s.harvest.provider,
    embed_provider: s.embed.provider,
    dream_enabled: s.dream.enabled,
    backup_enabled: s.backup.enabled,
    tasks,
  };
}
