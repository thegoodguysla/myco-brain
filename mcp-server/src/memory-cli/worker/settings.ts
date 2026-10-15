/**
 * The worker's settings, with defaults, read from the same config file as the
 * rest of the CLI. Everything has a sane default so `mycobrain-memory worker`
 * runs with no worker section at all: harvest, embed and the outbox are on,
 * Dream and backups are off until someone turns them on.
 */
import path from "node:path";
import {
  bindingName, stateDir, type DreamSection, type Env, type MemoryConfig, type ModelProviderName,
} from "../config.js";

export const TASKS = ["harvest", "embed", "outbox", "dream", "backup"] as const;
export type TaskName = (typeof TASKS)[number];

export const DEFAULT_INTERVALS: Record<TaskName, number> = {
  outbox: 120,
  harvest: 300,
  embed: 600,
  dream: 86_400,
  backup: 86_400,
};

export const DREAM_KINDS = ["duplicate", "conflict", "staleness", "relationship", "dossier", "pattern"] as const;
export type DreamKind = (typeof DREAM_KINDS)[number];

export interface WorkerSettings {
  intervals: Record<TaskName, number>;
  maxBackoffSeconds: number;
  logFile: string;
  stateDir: string;
  harvest: {
    provider: ModelProviderName;
    model?: string;
    command?: string;
    apiKeyRef?: string;
    timeoutSeconds: number;
    binding: string;
    maxSessionsPerRun: number;
    maxFacts: number;
    sourceKind: string;
    discoverCodexSessions: boolean;
  };
  embed: {
    provider: "ollama" | "openai" | "none";
    model: string;
    url: string;
    apiKeyRef?: string;
    binding: string;
    batch: number;
    maxPerRun: number;
  };
  dream: {
    enabled: boolean;
    provider: ModelProviderName;
    model?: string;
    command?: string;
    apiKeyRef?: string;
    timeoutSeconds: number;
    binding: string;
    reviewBinding: string;
    kinds: DreamKind[];
    minAtoms: number;
    maxPerKind: number;
    queueCeiling: number;
    maxPatterns: number;
    staleDays: Record<string, number>;
    patternScope?: { entity: string; entityKind?: string; house: string };
    applyApprovedMerges: boolean;
  };
  backup: {
    enabled: boolean;
    dir: string;
    keep: number;
    databaseUrlRef?: string;
  };
}

function positive(n: unknown, fallback: number): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;
}

function expand(p: string, env: Env): string {
  const home = env.HOME ?? "";
  return p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p;
}

export function workerSettings(env: Env, cfg: MemoryConfig): WorkerSettings {
  const dir = stateDir(env, cfg);
  const w = cfg.worker ?? {};
  const h = cfg.harvest ?? {};
  const e = cfg.embed ?? {};
  const d: DreamSection = cfg.dream ?? {};
  const b = cfg.backup ?? {};
  const intervals = { ...DEFAULT_INTERVALS };
  for (const task of TASKS) intervals[task] = positive(w.intervals?.[task], DEFAULT_INTERVALS[task]);
  const fallbackBinding = bindingName(env, cfg);
  const embedProvider = e.provider ?? "ollama";
  return {
    intervals,
    maxBackoffSeconds: positive(w.maxBackoffSeconds, 1800),
    logFile: w.logFile === "-" ? "-" : expand(w.logFile ?? path.join(dir, "logs", "worker.log"), env),
    stateDir: dir,
    harvest: {
      provider: h.provider ?? "claude-cli",
      model: h.model,
      command: h.command,
      apiKeyRef: h.apiKeyRef,
      timeoutSeconds: positive(h.timeoutSeconds, 300),
      binding: h.binding ?? fallbackBinding,
      maxSessionsPerRun: positive(h.maxSessionsPerRun, 25),
      maxFacts: positive(h.maxFacts, 5),
      sourceKind: h.sourceKind ?? "manual",
      discoverCodexSessions: h.discoverCodexSessions ?? true,
    },
    embed: {
      provider: embedProvider,
      model: e.model ?? (embedProvider === "openai" ? "text-embedding-3-small" : "nomic-embed-text"),
      url: (e.url ?? (embedProvider === "openai" ? "https://api.openai.com" : cfg.ollamaUrl ?? "http://127.0.0.1:11434"))
        .replace(/\/+$/, ""),
      apiKeyRef: e.apiKeyRef,
      binding: e.binding ?? fallbackBinding,
      batch: positive(e.batch, 64),
      maxPerRun: positive(e.maxPerRun, 2000),
    },
    dream: {
      enabled: d.enabled === true,
      // Dream reuses the harvest model unless it names its own.
      provider: d.provider ?? h.provider ?? "claude-cli",
      model: d.model ?? (d.provider ? undefined : h.model),
      command: d.command ?? (d.provider ? undefined : h.command),
      apiKeyRef: d.apiKeyRef ?? (d.provider ? undefined : h.apiKeyRef),
      timeoutSeconds: positive(d.timeoutSeconds, 600),
      binding: d.binding ?? "dream",
      reviewBinding: d.reviewBinding ?? "review",
      kinds: (d.kinds ?? [...DREAM_KINDS]).filter((k): k is DreamKind => (DREAM_KINDS as readonly string[]).includes(k)),
      minAtoms: positive(d.minAtoms, 5),
      maxPerKind: positive(d.maxPerKind, 8),
      queueCeiling: positive(d.queueCeiling, 12),
      maxPatterns: positive(d.maxPatterns, 3),
      staleDays: { deal_clock: 21, perishable: 14, ...(d.staleDays ?? {}) },
      patternScope: d.patternScope && d.patternScope.entity && d.patternScope.house ? d.patternScope : undefined,
      applyApprovedMerges: d.applyApprovedMerges === true,
    },
    backup: {
      enabled: b.enabled === true,
      dir: expand(b.dir ?? path.join(dir, "backups"), env),
      keep: positive(b.keep, 14),
      databaseUrlRef: b.databaseUrlRef,
    },
  };
}
