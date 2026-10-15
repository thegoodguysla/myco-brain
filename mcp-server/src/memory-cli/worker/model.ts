/**
 * One small model call, through whichever provider the user already has.
 *
 * The default is the user's own subscription CLI (`claude -p`, or `codex
 * exec`), so the worker needs no API key. An API key is the alternative, never
 * a requirement. `none` turns every model-backed task off.
 *
 * The CLI child is fenced in:
 * - an empty working directory (one stable directory under the state dir when
 *   the worker names it, so Claude Code's per-directory project folder is one
 *   folder, removed again after the run while it holds nothing), so it cannot
 *   read or edit a project;
 * - a minimal environment (HOME, PATH, locale) plus the harvest-child marker,
 *   so its own session hooks neither recall, nudge, nor queue another harvest;
 * - no tools, no MCP servers, no persisted session;
 * - a hard timeout that kills the whole process group.
 *
 * Errors come back as a short kind ("provider:timeout", "provider:auth"), never
 * the child's output: that output can quote the transcript.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveCredentialRef, type Env, type ModelProviderName } from "../config.js";
import type { FetchLike } from "../embed.js";

export type ModelResult = { text: string; error?: undefined } | { text?: undefined; error: string };

export interface ModelProvider {
  readonly name: ModelProviderName | "fake";
  complete(prompt: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ModelResult>;
}

export interface ModelOptions {
  provider: ModelProviderName;
  model?: string;
  command?: string;
  apiKeyRef?: string;
  timeoutSeconds: number;
}

export const DEFAULT_MODELS: Record<Exclude<ModelProviderName, "none">, string | undefined> = {
  "claude-cli": "haiku",
  // Codex uses whatever model the user's own Codex is set to unless one is named.
  "codex-cli": undefined,
  "anthropic-api": "claude-haiku-4-5",
  "openai-api": "gpt-4.1-mini",
};

export function classifyError(text: string): string {
  const t = text.toLowerCase();
  if (/(oauth|authenticat|unauthori[sz]ed|log ?in|401|403|invalid api key|api key)/.test(t)) return "provider:auth";
  if (/(rate limit|quota|429|usage limit|overloaded|529)/.test(t)) return "provider:capacity";
  return "provider:execution";
}

/** The child's environment: just enough to run, and marked as a harvest child. */
export function childEnv(env: Env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL", "SHELL", "CODEX_HOME"]) {
    const v = env[key];
    if (v) out[key] = v;
  }
  out.MYCOBRAIN_MEMORY_HARVEST_CHILD = "1";
  out.MEMORY_HARVEST_CHILD = "1";
  return out;
}

/** Resolve a command name on PATH, or null. Absolute paths are checked as given. */
export function findCommand(name: string, env: Env): string | null {
  const isFile = (p: string) => {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(name)) return isFile(name) ? name : null;
  if (name.includes("/")) return null;
  const dirs = (env.PATH ?? "").split(path.delimiter).filter(Boolean);
  const home = env.HOME ?? "";
  // Common install locations that a launchd PATH often lacks.
  if (home) dirs.push(path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"));
  dirs.push("/opt/homebrew/bin", "/usr/local/bin");
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  return null;
}

export interface RunResult { code: number | null; stdout: string; stderr: string; timedOut: boolean }

export type Runner = (argv: string[], opts: { input: string; env: Record<string, string>; cwd: string; timeoutMs: number; signal?: AbortSignal }) => Promise<RunResult>;

const MAX_OUTPUT = 4_000_000;

/** Spawn in its own process group and kill the group on timeout or abort. */
export const spawnRunner: Runner = (argv, opts) => new Promise((resolve) => {
  let stdout = "";
  let stderr = "";
  let timedOut = false;
  let settled = false;
  const child = spawn(argv[0], argv.slice(1), {
    cwd: opts.cwd, env: opts.env, stdio: ["pipe", "pipe", "pipe"], detached: true,
  });
  const killGroup = () => {
    try {
      if (child.pid) process.kill(-child.pid, "SIGTERM");
    } catch {
      // already gone
    }
    setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }, 5000).unref();
  };
  const timer = setTimeout(() => { timedOut = true; killGroup(); }, opts.timeoutMs);
  const onAbort = () => { timedOut = true; killGroup(); };
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  child.stdout.on("data", (d: Buffer) => { if (stdout.length < MAX_OUTPUT) stdout += d.toString("utf8"); });
  child.stderr.on("data", (d: Buffer) => { if (stderr.length < MAX_OUTPUT) stderr += d.toString("utf8"); });
  const finish = (code: number | null) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
    resolve({ code, stdout, stderr, timedOut });
  };
  child.on("error", () => finish(127));
  child.on("close", (code) => finish(code));
  child.stdin.on("error", () => undefined);
  child.stdin.end(opts.input);
});

function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-model-"));
  return fn(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

/**
 * Run in `dir`, a directory the worker owns, kept empty: anything found in it
 * is cleared first, because a project's `.claude/settings.json` there would be
 * read by `--setting-sources project`.
 */
async function withWorkDir<T>(dir: string, fn: (dir: string) => Promise<T>): Promise<T> {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (fs.readdirSync(dir).length) {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return fn(dir);
}

/** Claude Code's folder name for a working directory: every non-alphanumeric becomes "-". */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

/** True when `dir` holds no files, only (possibly nested) empty directories. */
function holdsNothing(dir: string): boolean {
  for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!d.isDirectory() || d.isSymbolicLink() || !holdsNothing(path.join(dir, d.name))) return false;
  }
  return true;
}

/**
 * Claude Code makes `~/.claude/projects/<cwd as a name>/` (with an empty
 * `memory/`) for every directory it runs in, even with no session saved.
 * Remove the one for the child's own working directory, and only when it
 * holds nothing; any other folder, or one with a file in it, is left alone.
 * Returns true when it removed one.
 */
export function removeEmptyClaudeProject(home: string | undefined, cwd: string): boolean {
  if (!home) return false;
  const names = new Set([claudeProjectDirName(cwd)]);
  try {
    names.add(claudeProjectDirName(fs.realpathSync(cwd)));
  } catch {
    // cwd is gone; the literal name is the only candidate
  }
  let removed = false;
  for (const name of names) {
    const dir = path.join(home, ".claude", "projects", name);
    try {
      if (!fs.lstatSync(dir).isDirectory() || !holdsNothing(dir)) continue;
      fs.rmSync(dir, { recursive: true });
      removed = true;
    } catch {
      // absent, or not ours to judge
    }
  }
  return removed;
}

/** Parse `claude -p --output-format json`: one result object. */
export function parseClaudeOutput(stdout: string): ModelResult {
  let obj: unknown;
  try {
    obj = JSON.parse(stdout.trim());
  } catch {
    return { error: "provider:invalid_envelope" };
  }
  if (!obj || typeof obj !== "object") return { error: "provider:invalid_envelope" };
  const o = obj as Record<string, unknown>;
  if (o.is_error === true || (typeof o.subtype === "string" && o.subtype !== "success")) {
    return { error: classifyError(String(o.result ?? o.subtype ?? "")) };
  }
  if (typeof o.result !== "string" || !o.result.trim()) return { error: "provider:no_completion" };
  return { text: o.result.trim() };
}

/** Parse `codex exec --json`: JSON-lines events; the last agent message wins. */
export function parseCodexOutput(stdout: string): ModelResult {
  const answers: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return { error: "provider:invalid_envelope" };
    }
    if (event.type === "error" || event.type === "turn.failed") return { error: classifyError(JSON.stringify(event)) };
    if (event.type === "item.completed") {
      const item = (event.item ?? {}) as Record<string, unknown>;
      if (item.type === "agent_message") answers.push(String(item.text ?? ""));
      else if (item.type !== "reasoning" && item.type !== "error") return { error: "provider:unexpected_tool_use" };
    }
  }
  const last = answers[answers.length - 1]?.trim();
  return last ? { text: last } : { error: "provider:no_completion" };
}

/**
 * The harvest/Dream child, isolated from the user's own Claude Code setup. The
 * transcript is the prompt, so nothing of the user's may see it:
 *
 *   --setting-sources project   no user or local settings, so none of the
 *                               user's hooks, plugins or permissions load; the
 *                               child runs in an empty temporary directory, so
 *                               there is no project either
 *   --settings {"disableAllHooks":true}   and no hook at all, from anywhere
 *   --strict-mcp-config --mcp-config {"mcpServers":{}}   no MCP server
 *   --tools ""                  no tools
 *   --disable-slash-commands    no skills
 *   --no-session-persistence    nothing saved to resume
 *
 * Not --bare: it reads auth only from ANTHROPIC_API_KEY, and the default
 * provider runs on the user's Claude subscription.
 */
export function claudeArgv(bin: string, model: string): string[] {
  return [bin, "-p", "--model", model, "--output-format", "json",
    "--setting-sources", "project", "--settings", JSON.stringify({ disableAllHooks: true }),
    "--strict-mcp-config", "--mcp-config", JSON.stringify({ mcpServers: {} }),
    "--tools", "", "--disable-slash-commands", "--no-session-persistence"];
}

/**
 * The Codex child, likewise: no user config.toml (so no MCP servers, no
 * profile), no execpolicy rules, hooks off, nothing persisted, read-only.
 */
export function codexArgv(bin: string, model?: string): string[] {
  return [bin, "exec", "--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only",
    ...(model ? ["-m", model] : []),
    "-c", "features.hooks=false", "-c", "web_search=\"disabled\"", "-c", "model_reasoning_effort=\"low\"", "--json", "-"];
}

export interface ProviderDeps {
  env: Env;
  runner?: Runner;
  fetchImpl?: FetchLike;
  /** A stable, empty working directory for the CLI child (the worker's state dir). Unset: a fresh temp dir per call. */
  workDir?: string;
}

class CliProvider implements ModelProvider {
  constructor(
    readonly name: "claude-cli" | "codex-cli",
    private readonly opts: ModelOptions,
    private readonly deps: ProviderDeps,
  ) {}

  async complete(prompt: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ModelResult> {
    const fallback = this.name === "claude-cli" ? "claude" : "codex";
    const bin = findCommand(this.opts.command || fallback, this.deps.env);
    if (!bin) return { error: "provider:unavailable" };
    const model = this.opts.model ?? DEFAULT_MODELS[this.name];
    const argv = this.name === "claude-cli" ? claudeArgv(bin, model ?? "haiku") : codexArgv(bin, model);
    const runner = this.deps.runner ?? spawnRunner;
    const run = (cwd: string) => runner(argv, {
      input: prompt, env: childEnv(this.deps.env), cwd,
      timeoutMs: o.timeoutMs ?? this.opts.timeoutSeconds * 1000, signal: o.signal,
    }).finally(() => {
      if (this.name === "claude-cli") removeEmptyClaudeProject(this.deps.env.HOME, cwd);
    });
    const res = this.deps.workDir ? await withWorkDir(this.deps.workDir, run) : await withTempDir(run);
    if (res.timedOut) return { error: "provider:timeout" };
    if (res.code === 127) return { error: "provider:unavailable" };
    if (res.code !== 0) return { error: classifyError(res.stdout + "\n" + res.stderr) };
    return this.name === "claude-cli" ? parseClaudeOutput(res.stdout) : parseCodexOutput(res.stdout);
  }
}

class ApiProvider implements ModelProvider {
  constructor(
    readonly name: "anthropic-api" | "openai-api",
    private readonly opts: ModelOptions,
    private readonly deps: ProviderDeps,
  ) {}

  async complete(prompt: string, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ModelResult> {
    const ref = this.opts.apiKeyRef ?? (this.name === "anthropic-api" ? "env:ANTHROPIC_API_KEY" : "env:OPENAI_API_KEY");
    let key: string | undefined;
    try {
      key = resolveCredentialRef(ref, this.deps.env);
    } catch {
      return { error: "provider:auth" };
    }
    if (!key) return { error: "provider:auth" };
    const model = this.opts.model ?? DEFAULT_MODELS[this.name] ?? "";
    const doFetch: FetchLike = this.deps.fetchImpl ?? ((url, init) => fetch(url, init));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? this.opts.timeoutSeconds * 1000);
    const onAbort = () => controller.abort();
    o.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const anthropic = this.name === "anthropic-api";
      const res = await doFetch(anthropic ? "https://api.anthropic.com/v1/messages" : "https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: anthropic
          ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }
          : { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(anthropic
          ? { model, max_tokens: 4096, messages: [{ role: "user", content: prompt }] }
          : { model, messages: [{ role: "user", content: prompt }] }),
        signal: controller.signal,
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) return { error: "provider:auth" };
        if (res.status === 429 || res.status === 529) return { error: "provider:capacity" };
        return { error: "provider:execution" };
      }
      const body = (await res.json()) as Record<string, unknown>;
      let text = "";
      if (anthropic) {
        const content = Array.isArray(body.content) ? body.content as Array<Record<string, unknown>> : [];
        text = content.filter((b) => b.type === "text").map((b) => String(b.text ?? "")).join("");
      } else {
        const choices = Array.isArray(body.choices) ? body.choices as Array<Record<string, unknown>> : [];
        const message = (choices[0]?.message ?? {}) as Record<string, unknown>;
        text = typeof message.content === "string" ? message.content : "";
      }
      return text.trim() ? { text: text.trim() } : { error: "provider:no_completion" };
    } catch {
      return { error: controller.signal.aborted ? "provider:timeout" : "provider:unavailable" };
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
    }
  }
}

/** The configured provider, or null for `none`. */
export function selectProvider(opts: ModelOptions, deps: ProviderDeps): ModelProvider | null {
  switch (opts.provider) {
    case "none": return null;
    case "claude-cli": case "codex-cli": return new CliProvider(opts.provider, opts, deps);
    case "anthropic-api": case "openai-api": return new ApiProvider(opts.provider, opts, deps);
    default: throw new Error(`unknown model provider ${JSON.stringify(opts.provider)}; expected claude-cli, codex-cli, anthropic-api, openai-api or none`);
  }
}
