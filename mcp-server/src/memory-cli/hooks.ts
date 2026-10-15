/**
 * Agent hooks: session start, each prompt, session end.
 *
 * Fail open, always. A memory hook that can break a session is worse than no
 * memory hook, so every path exits 0 and a dead database costs one quiet
 * second plus a one-line note.
 *
 * The harvester (WP4) runs a headless agent to read finished transcripts. That
 * agent opens a session, which ends, which fires these hooks, which would
 * queue another harvest. MYCOBRAIN_MEMORY_HARVEST_CHILD stops memory from
 * eating itself, and keeps recall and nudges out of the child's context.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bindingDefaults, harvestQueuePath, loadConfig, stateDir, type Env } from "./config.js";
import {
  cachedCatalog, connect, EXIT, liveCatalog, ownerName, resolveSession, watchdog, type Io, type Session,
} from "./context.js";
import type { DbHandle } from "./db.js";
import { appendLine, withLock, writeAtomic } from "./files.js";
import { runRecall } from "./commands.js";
import { parseArgs, UsageError } from "./args.js";
import { parseHookPayload } from "./payload.js";
import { applyFocus, broaden, MIN_PROMPT_CHARS, promptFocus, type Focus } from "./query.js";
import { renderBanner, renderRecall, UNAVAILABLE_NOTE, WRITE_NUDGE } from "./render.js";
import { activeTemplate, renderTemplateGuidance } from "./templates.js";
import type { MemoryConfig } from "./config.js";

export const HOOK_BUDGET_MS = 5000;
export const NUDGE_EVERY = 10;
/** Facts shown per prompt; a focused prompt ranks a larger pool and keeps this many. */
export const PROMPT_RECALL_LIMIT = 4;
export const PROMPT_FOCUS_POOL = 12;

/**
 * The agent's JSON, or "" if stdin never closes. An agent that leaves stdin
 * open must not be able to hang its own session on a memory hook.
 */
export async function readPayload(io: Io, ms = 1000): Promise<string> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<string>((resolve) => { timer = setTimeout(() => resolve(""), ms); });
  try {
    return await Promise.race([io.readStdin().catch(() => ""), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export function isHarvestChild(env: Env): boolean {
  return Boolean(env.MYCOBRAIN_MEMORY_HARVEST_CHILD || env.MEMORY_HARVEST_CHILD);
}

/** Run `body` with a hard time budget; whatever happens, the hook exits 0. */
async function failOpen(io: Io, label: string, body: () => Promise<void>, budgetMs: number): Promise<number> {
  let expired = false;
  const cancel = watchdog(budgetMs, () => {
    expired = true;
    io.out(UNAVAILABLE_NOTE);
    io.err(`mycobrain-memory ${label}: timed out after ${budgetMs} ms`);
    // A pending socket must not hold the agent's session open.
    (io.exit ?? process.exit)(EXIT.OK);
  });
  try {
    await body();
  } catch (err) {
    if (!expired) {
      io.out(UNAVAILABLE_NOTE);
      io.err(`mycobrain-memory ${label}: ${(err as Error).message ?? String(err)}`.split("\n")[0]);
    }
  } finally {
    cancel();
  }
  return EXIT.OK;
}

async function withDb(io: Io, s: Session, fn: (db: DbHandle) => Promise<void>): Promise<void> {
  const db = await connect(io, s, "hook");
  try {
    await fn(db);
  } finally {
    await db.close();
  }
}

/**
 * Session start: a small recency slice of lessons, then where memory lives
 * and how to write to it. Six, not twenty: with no prompt yet there is no
 * question, so this is an orientation, not an answer.
 */
export async function hookSessionStart(io: Io, binding: string | undefined, budgetMs = HOOK_BUDGET_MS): Promise<number> {
  if (isHarvestChild(io.env)) return EXIT.OK;
  await readPayload(io);
  return failOpen(io, "session-start", async () => {
    let s: Session;
    try {
      s = resolveSession(io, binding);
    } catch (err) {
      io.out(`Memory is not configured yet (${(err as Error).message}). Run \`mycobrain-memory health\` for details.`);
      return;
    }
    try {
      await withDb(io, s, async (db) => {
        const { rows } = await runRecall(io, s, db, {
          filters: { factType: "lesson", limit: 6 }, rawQuery: null, semantic: false, embedTimeoutMs: 0,
        });
        const cat = await liveCatalog(io, s, db, 2);
        const recall = renderRecall(rows, { heading: "## Memory: most recently learned", width: 220 });
        if (recall) {
          io.out(recall);
          io.out("");
        }
        io.out(renderBanner({
          ownerName: ownerName(s.cfg, cat), houses: cat.houses, entities: cat.entities,
          binding: s.binding.binding, primaryHouse: s.cfg.primaryHouse, guidance: templateGuidance(s.cfg),
          canWriteInternal: canWriteInternal(s),
        }));
      });
    } catch (err) {
      // The store is down; still say where memory lives, from the last good read.
      io.out(UNAVAILABLE_NOTE + "\n");
      const cat = cachedCatalog(io, s);
      io.out(renderBanner({
        ownerName: ownerName(s.cfg, cat), houses: cat.houses, entities: cat.entities,
        binding: s.binding.binding, primaryHouse: s.cfg.primaryHouse, guidance: templateGuidance(s.cfg),
        canWriteInternal: canWriteInternal(s),
      }));
      io.err(`mycobrain-memory session-start: ${(err as Error).message}`.split("\n")[0]);
    }
  }, budgetMs);
}

/** The owner's own bindings may write `internal`; a binding capped at `normal` may not. */
function canWriteInternal(s: Session): boolean {
  return bindingDefaults(s.cfg, s.binding.binding).sensitivity === "internal";
}

/** The configured template's banner block, or null (no template, or one that cannot be read). */
export function templateGuidance(cfg: MemoryConfig): string | null {
  const t = activeTemplate(cfg);
  return t ? renderTemplateGuidance(t, cfg.businessName) : null;
}

function counterPath(io: Io, session: string | null): string {
  const cfg = loadConfig(io.env);
  const key = crypto.createHash("sha256").update(session ?? "unknown").digest("hex").slice(0, 16);
  return path.join(stateDir(io.env, cfg), "prompt-counts", key);
}

/** Count this prompt for the session; true on every NUDGE_EVERY-th. */
export function countPrompt(io: Io, session: string | null): boolean {
  try {
    const file = counterPath(io, session);
    let n = 0;
    try {
      n = Number(fs.readFileSync(file, "utf8").trim()) || 0;
    } catch {
      n = 0;
    }
    n += 1;
    writeAtomic(file, String(n));
    return n % NUDGE_EVERY === 0;
  } catch {
    return false;
  }
}

/**
 * Each prompt: rank the store against what was just asked, with a small n.
 * Short prompts are skipped: retrieval is lexical by default, so a query built
 * from "yes, go on" returns noise dressed as relevance.
 */
export async function hookPrompt(io: Io, binding: string | undefined, budgetMs = HOOK_BUDGET_MS): Promise<number> {
  if (isHarvestChild(io.env)) return EXIT.OK;
  const payload = parseHookPayload(await readPayload(io));
  const prompt = payload.prompt ?? "";
  if (prompt.trim().length < MIN_PROMPT_CHARS) return EXIT.OK;
  return failOpen(io, "prompt", async () => {
    let s: Session;
    try {
      s = resolveSession(io, binding);
    } catch {
      return; // Not configured: the session-start hook already said so once.
    }
    // A prompt that names a client gets that client's facts first, and none
    // from another client. The names come from the catalog cached at session
    // start (a file read, no extra query); no cache, no focus.
    const neutral = s.cfg.primaryHouse ? [s.cfg.primaryHouse] : [];
    let focus: Focus = { houses: [], entities: [] };
    try {
      const cat = cachedCatalog(io, s);
      focus = promptFocus(prompt, cat.houses, cat.entities, neutral);
    } catch {
      // no focus
    }
    const focused = focus.houses.length > 0 || focus.entities.length > 0;
    await withDb(io, s, async (db) => {
      const { rows } = await runRecall(io, s, db, {
        filters: { query: broaden(prompt), limit: focused ? PROMPT_FOCUS_POOL : PROMPT_RECALL_LIMIT },
        rawQuery: prompt,
        semantic: Boolean(s.cfg.hookSemantic),
        embedTimeoutMs: 800,
      });
      const shown = applyFocus(rows, focus, neutral, PROMPT_RECALL_LIMIT);
      const text = renderRecall(shown, { heading: "## Memory: from the shared store", width: 300, query: prompt });
      if (text) io.out(text);
    }).catch((err) => {
      io.out(UNAVAILABLE_NOTE);
      io.err(`mycobrain-memory prompt: ${(err as Error).message}`.split("\n")[0]);
    });
    // Occasionally, not every prompt: a block that says the same thing every
    // turn is a block readers learn to skip.
    if (countPrompt(io, payload.session)) io.out("\n" + WRITE_NUDGE);
  }, budgetMs);
}

/**
 * Session end: record where the finished transcript lives, and nothing else.
 * Extraction is slow and costs a model call; nothing slow belongs on the path
 * that closes a session. The WP4 harvester drains the queue.
 */
export async function hookSessionEnd(io: Io, binding: string | undefined): Promise<number> {
  if (isHarvestChild(io.env)) return EXIT.OK;
  try {
    const payload = parseHookPayload(await readPayload(io));
    if (!payload.transcriptPath || !fs.existsSync(payload.transcriptPath)) return EXIT.OK;
    const cfg = loadConfig(io.env);
    const runtime = binding || io.env.MYCOBRAIN_MEMORY_AS || cfg.binding || "claude-code";
    const entry = {
      transcript: payload.transcriptPath,
      session: payload.session ?? "",
      runtime,
      cwd: payload.cwd ?? "",
      reason: payload.reason ?? "",
      queued_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    };
    enqueueHarvest(harvestQueuePath(io.env, cfg), entry);
  } catch (err) {
    io.err(`Memory capture queue unavailable (${(err as Error).message}); the transcript remains on disk for recovery.`);
  }
  return EXIT.OK;
}

export interface HarvestEntry {
  transcript: string;
  session: string;
  runtime: string;
  cwd: string;
  reason: string;
  queued_at: string;
}

/** Locked, fsynced append. The harvester must take the same `<queue>.lock` when it rewrites the file. */
export function enqueueHarvest(queue: string, entry: HarvestEntry): void {
  withLock(queue, () => appendLine(queue, JSON.stringify(entry)));
}

// ── hook config snippets ──────────────────────────────────────────────────

export function hookSnippet(runtime: "claude-code" | "codex", command = "mycobrain-memory", binding?: string): Record<string, unknown> {
  const as = binding ?? (runtime === "codex" ? "codex" : "claude-code");
  const cmd = (event: string) => `${command} hook ${event} --as ${as}`;
  if (runtime === "claude-code") {
    return {
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: cmd("session-start"), timeout: 10 }] }],
        UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd("prompt"), timeout: 8 }] }],
        SessionEnd: [{ hooks: [{ type: "command", command: cmd("session-end"), timeout: 5 }] }],
      },
    };
  }
  return {
    hooks: {
      SessionStart: [{
        matcher: "startup|resume|compact",
        hooks: [{ type: "command", command: cmd("session-start"), statusMessage: "Loading shared memory...", timeout: 10 }],
      }],
      UserPromptSubmit: [{
        hooks: [{ type: "command", command: cmd("prompt"), statusMessage: "Checking shared memory...", timeout: 8 }],
      }],
      SessionEnd: [{
        hooks: [{ type: "command", command: cmd("session-end"), statusMessage: "Filing what this session learned...", timeout: 5 }],
      }],
    },
  };
}

export function hooksPrint(io: Io, argv: string[]): number {
  const a = parseArgs(argv, { values: ["runtime", "command", "as"] });
  const runtime = a.flags.runtime;
  if (runtime !== "claude-code" && runtime !== "codex") throw new UsageError("hooks print needs --runtime claude-code|codex");
  const where = runtime === "claude-code"
    ? "Merge into ~/.claude/settings.json (or a project's .claude/settings.json):"
    : "Merge into ~/.codex/hooks.json, and enable hooks in ~/.codex/config.toml with `[features]` `hooks = true`:";
  // Instructions on stderr so stdout stays valid JSON (`> snippet.json` or `| jq` work).
  io.err(where);
  io.out(JSON.stringify(hookSnippet(runtime, a.flags.command || "mycobrain-memory", a.flags.as), null, 2));
  return EXIT.OK;
}
