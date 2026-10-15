/**
 * Configuration for `mycobrain-memory`.
 *
 * One JSON file, ~/.config/mycobrain/memory.json by default (MYCOBRAIN_MEMORY_CONFIG
 * moves it). Environment variables win over the file so a single process can be
 * pointed somewhere else without editing it:
 *
 *   MEMORY_DATABASE_URL        overrides databaseUrl
 *   MEMORY_GATEWAY_CREDENTIAL  overrides the credential (the value itself)
 *   MEMORY_GATEWAY_AUDIENCE    overrides the audience
 *   MYCOBRAIN_MEMORY_AS        overrides the default binding name
 *
 * The file never holds the credential itself, only a reference to it
 * (`env:NAME` or `file:/path`), so the config can be read, shown and copied
 * without leaking anything. The file is still written 0600 because the
 * database URL usually carries a password.
 *
 * This module deliberately does not load a `.env` file. Hooks run in whatever
 * directory the agent was started in, and a project's `.env` must never be
 * able to redirect where memory is read from or written to.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type Env = Record<string, string | undefined>;

export interface BindingConfig {
  audience?: string;
  credentialRef?: string;
  /**
   * This binding's write cap (`binding add` sets it). A binding capped at
   * `normal` has its `internal` writes refused, so its writes are `normal`.
   * Unset (the owner's own bindings): `internal` is allowed, and each write
   * picks its sensitivity by the rule in sensitivity.ts.
   */
  sensitivity?: "normal" | "internal";
  /** Default house for this binding's writes, when its grants cover only some houses. */
  house?: string;
}

export interface HouseConfig {
  slug: string;
  displayName?: string;
}

export interface MemoryConfig {
  databaseUrl?: string;
  /** env:NAME or file:/path holding the gateway connection string (what `init` writes). */
  databaseUrlRef?: string;
  /** Default binding (runtime) name when --as is not given. */
  binding?: string;
  /** Default audience and credential reference, used when a binding has none. */
  audience?: string;
  credentialRef?: string;
  bindings?: Record<string, BindingConfig>;
  /** The owner's display name, shown in the session-start banner. */
  ownerName?: string;
  /** The owner's own house: where lessons land when --house is not given. */
  primaryHouse?: string;
  /** The business this memory serves, shown in the banner's template guidance. */
  businessName?: string;
  /** A built-in template id (see `mycobrain-memory template list`). */
  template?: string;
  /** A template JSON file; wins over `template`. */
  templatePath?: string;
  /** env:NAME or file:/path to the owner/admin connection, for `house add` and `entity add`. */
  adminDatabaseUrlRef?: string;
  /** The database the memory lives in, applied to the admin connection (its login may name another). */
  adminDatabase?: string;
  /** Role to SET ROLE to on the admin connection, when the schema owner cannot log in itself. */
  ownerRole?: string;
  /** Optional additions to what the database reports (from a template). */
  houses?: Array<HouseConfig | string>;
  entities?: string[];
  stateDir?: string;
  ollamaUrl?: string;
  embedModel?: string;
  /** Rank per-prompt recall on meaning too. Off by default: hooks stay lexical and fast. */
  hookSemantic?: boolean;
  connectTimeoutMs?: number;
  statementTimeoutMs?: number;
  /** Background worker sections (see worker/settings.ts for defaults). */
  worker?: WorkerSection;
  harvest?: HarvestSection;
  embed?: EmbedSection;
  dream?: DreamSection;
  backup?: BackupSection;
}

export interface WorkerSection {
  /** Seconds between runs, per task. */
  intervals?: Partial<Record<"harvest" | "embed" | "outbox" | "dream" | "backup", number>>;
  /** Longest wait after repeated failures to reach the store, in seconds. */
  maxBackoffSeconds?: number;
  /** JSON-lines log file; default <stateDir>/logs/worker.log. "-" logs to stderr. */
  logFile?: string;
}

export type ModelProviderName = "claude-cli" | "codex-cli" | "anthropic-api" | "openai-api" | "none";

export interface ModelSection {
  provider?: ModelProviderName;
  model?: string;
  /** Absolute path, or a name found on PATH, for the CLI providers. */
  command?: string;
  /** env:NAME or file:/path for the API providers. Never the key itself. */
  apiKeyRef?: string;
  timeoutSeconds?: number;
}

export interface HarvestSection extends ModelSection {
  /** Binding used when a queued transcript's runtime has no binding of its own. */
  binding?: string;
  maxSessionsPerRun?: number;
  maxFacts?: number;
  sourceKind?: string;
  /** Also read finished Codex sessions from ~/.codex/sessions (only when a codex binding is configured). */
  discoverCodexSessions?: boolean;
}

export interface EmbedSection {
  provider?: "ollama" | "openai" | "none";
  model?: string;
  url?: string;
  apiKeyRef?: string;
  binding?: string;
  batch?: number;
  maxPerRun?: number;
}

export interface DreamSection extends ModelSection {
  enabled?: boolean;
  /** Proposes: needs read, propose and write. */
  binding?: string;
  /** Reviews and applies: needs admin. */
  reviewBinding?: string;
  kinds?: Array<"duplicate" | "conflict" | "staleness" | "relationship" | "dossier" | "pattern">;
  minAtoms?: number;
  maxPerKind?: number;
  queueCeiling?: number;
  maxPatterns?: number;
  staleDays?: Record<string, number>;
  /** The entity (and its house) that cross-client patterns are filed under, usually the business itself. */
  patternScope?: { entity: string; entityKind?: string; house: string };
  /** Hook point; see worker/dream.ts. Has no effect until the schema provides apply_dream_merge. */
  applyApprovedMerges?: boolean;
}

export interface BackupSection {
  enabled?: boolean;
  dir?: string;
  keep?: number;
  /** env:NAME or file:/path holding a connection string for a role that can read the memory schema. */
  databaseUrlRef?: string;
}

export interface ResolvedBinding {
  binding: string;
  databaseUrl?: string;
  audience?: string;
  credential?: string;
  /** Where each value came from, for `config show` and health. Never the values. */
  sources: { databaseUrl: string; audience: string; credential: string };
}

export const DEFAULT_BINDING = "claude-code";

export function homeDir(env: Env): string {
  return env.HOME || os.homedir();
}

export function expandHome(p: string, env: Env): string {
  if (p === "~") return homeDir(env);
  if (p.startsWith("~/")) return path.join(homeDir(env), p.slice(2));
  return p;
}

export function configPath(env: Env): string {
  const override = env.MYCOBRAIN_MEMORY_CONFIG;
  if (override) return expandHome(override, env);
  const base = env.XDG_CONFIG_HOME || path.join(homeDir(env), ".config");
  return path.join(base, "mycobrain", "memory.json");
}

export function stateDir(env: Env, cfg: MemoryConfig): string {
  if (env.MYCOBRAIN_STATE_DIR) return expandHome(env.MYCOBRAIN_STATE_DIR, env);
  if (cfg.stateDir) return expandHome(cfg.stateDir, env);
  const base = env.XDG_STATE_HOME || path.join(homeDir(env), ".local", "state");
  return path.join(base, "mycobrain");
}

export function harvestQueuePath(env: Env, cfg: MemoryConfig): string {
  if (env.MYCOBRAIN_MEMORY_QUEUE) return expandHome(env.MYCOBRAIN_MEMORY_QUEUE, env);
  return path.join(stateDir(env, cfg), "harvest-queue.jsonl");
}

export class ConfigError extends Error {}

export function loadConfig(env: Env): MemoryConfig {
  const file = configPath(env);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new ConfigError(`cannot read ${file}: ${(err as Error).message}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigError(`${file} is not valid JSON`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ConfigError(`${file} must hold a JSON object`);
  }
  return parsed as MemoryConfig;
}

/** Write the config with 0600 permissions, creating its directory 0700. */
export function saveConfig(env: Env, cfg: MemoryConfig): string {
  const file = configPath(env);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(cfg, null, 2) + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  // openSync's mode is filtered by umask and ignored for an existing file.
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
  return file;
}

/** Resolve `env:NAME` or `file:/path` to the credential value. */
export function resolveCredentialRef(ref: string, env: Env): string | undefined {
  if (ref.startsWith("env:")) {
    const value = env[ref.slice(4)];
    return value ? value.trim() : undefined;
  }
  if (ref.startsWith("file:")) {
    const file = expandHome(ref.slice(5), env);
    try {
      const value = fs.readFileSync(file, "utf8").trim();
      return value || undefined;
    } catch {
      return undefined;
    }
  }
  throw new ConfigError("credentialRef must start with env: or file: (the config never holds the credential itself)");
}

export function bindingName(env: Env, cfg: MemoryConfig, flag?: string): string {
  return flag || env.MYCOBRAIN_MEMORY_AS || cfg.binding || DEFAULT_BINDING;
}

/** Write defaults a binding carries in the config: its sensitivity cap (`internal` when unset) and house, when scoped. */
export function bindingDefaults(cfg: MemoryConfig, binding: string): { sensitivity: "normal" | "internal"; house?: string } {
  const b = cfg.bindings?.[binding];
  return { sensitivity: b?.sensitivity === "normal" ? "normal" : "internal", ...(b?.house ? { house: b.house } : {}) };
}

export function resolveBinding(env: Env, cfg: MemoryConfig, flag?: string): ResolvedBinding {
  const binding = bindingName(env, cfg, flag);
  const perBinding = cfg.bindings?.[binding] ?? {};
  const sources = { databaseUrl: "unset", audience: "unset", credential: "unset" };

  let databaseUrl: string | undefined;
  if (env.MEMORY_DATABASE_URL) {
    databaseUrl = env.MEMORY_DATABASE_URL;
    sources.databaseUrl = "env MEMORY_DATABASE_URL";
  } else if (env.MEMORY_DATABASE_URL_FILE) {
    databaseUrl = resolveCredentialRef(`file:${env.MEMORY_DATABASE_URL_FILE}`, env);
    sources.databaseUrl = "env MEMORY_DATABASE_URL_FILE";
  } else if (cfg.databaseUrl) {
    databaseUrl = cfg.databaseUrl;
    sources.databaseUrl = "config";
  } else if (cfg.databaseUrlRef) {
    databaseUrl = resolveCredentialRef(cfg.databaseUrlRef, env);
    sources.databaseUrl = databaseUrl ? `ref ${cfg.databaseUrlRef.split(":")[0]}:` : `ref ${cfg.databaseUrlRef.split(":")[0]}: (empty or missing)`;
  }

  let audience: string | undefined;
  if (env.MEMORY_GATEWAY_AUDIENCE) {
    audience = env.MEMORY_GATEWAY_AUDIENCE;
    sources.audience = "env MEMORY_GATEWAY_AUDIENCE";
  } else if (perBinding.audience) {
    audience = perBinding.audience;
    sources.audience = `config bindings.${binding}`;
  } else if (cfg.audience) {
    audience = cfg.audience;
    sources.audience = "config";
  }

  let credential: string | undefined;
  if (env.MEMORY_GATEWAY_CREDENTIAL) {
    credential = env.MEMORY_GATEWAY_CREDENTIAL.trim();
    sources.credential = "env MEMORY_GATEWAY_CREDENTIAL";
  } else if (env.MEMORY_GATEWAY_CREDENTIAL_FILE) {
    credential = resolveCredentialRef(`file:${env.MEMORY_GATEWAY_CREDENTIAL_FILE}`, env);
    sources.credential = "env MEMORY_GATEWAY_CREDENTIAL_FILE";
  } else {
    const ref = perBinding.credentialRef ?? cfg.credentialRef;
    if (ref) {
      credential = resolveCredentialRef(ref, env);
      sources.credential = credential ? `ref ${ref.split(":")[0]}:` : `ref ${ref.split(":")[0]}: (empty or missing)`;
    }
  }

  return { binding, databaseUrl, audience, credential, sources };
}

/** A connection string with any password replaced, safe to print. */
export function redactUrl(url: string | undefined): string {
  if (!url) return "(unset)";
  try {
    const u = new URL(url);
    if (u.password) u.password = "***";
    return u.toString();
  } catch {
    return url.replace(/:\/\/([^:@/]+):[^@]*@/, "://$1:***@");
  }
}

export function connectTimeoutMs(env: Env, cfg: MemoryConfig, fallback: number): number {
  const fromEnv = Number(env.MYCOBRAIN_MEMORY_CONNECT_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return cfg.connectTimeoutMs ?? fallback;
}

export function statementTimeoutMs(env: Env, cfg: MemoryConfig, fallback: number): number {
  const fromEnv = Number(env.MYCOBRAIN_MEMORY_STATEMENT_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return cfg.statementTimeoutMs ?? fallback;
}
