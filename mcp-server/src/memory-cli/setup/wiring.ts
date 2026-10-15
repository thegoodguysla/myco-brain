/**
 * Wiring automatic memory into each agent runtime, and taking it out again.
 *
 *   claude-code     hooks in ~/.claude/settings.json; MCP server in ~/.claude.json
 *                   (through `claude mcp add-json` when the CLI is present)
 *   codex           hooks in ~/.codex/hooks.json, `[features] hooks = true` and
 *                   `[mcp_servers.myco-memory]` in ~/.codex/config.toml
 *   claude-desktop  MCP server in claude_desktop_config.json
 *   cursor          MCP server in ~/.cursor/mcp.json
 *   windsurf        MCP server in ~/.codeium/windsurf/mcp_config.json
 *
 * Planning is pure: file contents in, proposed contents out, so every merge is
 * tested without a real home directory. Applying backs each file up with a
 * timestamp first, writes atomically, and records what it added in a manifest
 * (`setup-manifest.json`, next to the memory config) so `--uninstall` removes
 * exactly that and nothing else.
 *
 * No secret goes into any of these files. The MCP entries name files
 * (MEMORY_DATABASE_URL_FILE, MEMORY_GATEWAY_CREDENTIAL_FILE) that the server
 * reads at start; the files themselves are 0600 under the config directory.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CODEX_BLOCK_MARKER, mergeMcpServers, removeCodexBlock, removeMcpServer, resolveClientPath, upsertCodexBlock,
  type PathCtx, type ServerEntry,
} from "../../install.js";
import { hookSnippet } from "../hooks.js";

export const MCP_SERVER_NAME = "myco-memory";
export const HOOK_RUNTIMES = ["claude-code", "codex"] as const;
export const MCP_RUNTIMES = ["claude-code", "claude-desktop", "cursor", "windsurf", "codex"] as const;
export const SUPPORTED_RUNTIMES: readonly string[] = MCP_RUNTIMES;
export const MANIFEST_FILE = "setup-manifest.json";

export interface WiringInputs {
  home: string;
  platform: NodeJS.Platform;
  appData?: string;
  /** CODEX_HOME, when set; otherwise ~/.codex. */
  codexHome?: string;
  runtimes: string[];
  hooks: boolean;
  mcp: boolean;
  /** How hooks invoke the CLI: "mycobrain-memory", or an absolute node + script. */
  hookCommand: string;
  /** The MCP server process, without env. */
  mcpServer: { command: string; args: string[] };
  serviceUrlFile: string;
  credentialFile: (runtime: string) => string;
  /** When true, the `claude` CLI registers the Claude Code MCP server (it owns ~/.claude.json). */
  claudeCli: boolean;
}

export type ManifestEntry =
  | { kind: "hooks"; runtime: string; file: string; commands: string[]; createdFile: boolean }
  | { kind: "codex-feature"; file: string; previous: FeatureState; createdFile: boolean }
  | { kind: "mcp-json"; runtime: string; file: string; name: string; previous: unknown | null; createdFile: boolean; via: "file" | "claude-cli" }
  | { kind: "codex-mcp"; runtime: string; file: string; name: string; previousBlock: string | null; createdFile: boolean };

export interface Manifest {
  version: 1;
  updatedAt: string;
  entries: ManifestEntry[];
  service?: { installed: boolean; platform?: string };
  local?: { kind: "docker"; container: string; volume: string; port: number; image: string } | { kind: "existing"; port: number; user: string };
  backups?: string[];
  /**
   * Each edited file as it was before setup first touched it: the backup that
   * holds those bytes and their SHA-256. Uninstall writes them back verbatim
   * when the file, minus what setup added, still equals them.
   */
  originals?: Record<string, OriginalFile>;
  /** The current "setup check passed" fact, superseded by the next run's check. */
  selfCheckId?: string;
}

export interface OriginalFile {
  backup: string;
  sha256: string;
}

export interface FileChange {
  file: string;
  runtime: string;
  label: string;
  before: string | null;
  after: string | null;
  entry: ManifestEntry;
  /** For Claude Code's MCP server when the `claude` CLI is used instead of editing the file. */
  cli?: { add: string[]; remove: string[] | null };
  /** Uninstall only: `after` is the original file, byte for byte, from this backup. */
  verbatim?: { backup: string };
}

export type FeatureState = "absent-file" | "absent-table" | "absent-key" | "false" | "true" | "unmanaged";

// ── paths ─────────────────────────────────────────────────────────────────

export function codexDir(w: Pick<WiringInputs, "home" | "codexHome">): string {
  return w.codexHome || path.join(w.home, ".codex");
}

function pathCtx(w: WiringInputs): PathCtx {
  return { platform: w.platform, home: w.home, appData: w.appData, cwd: w.home, scope: "user" };
}

export function hookFile(w: WiringInputs, runtime: "claude-code" | "codex"): string {
  return runtime === "claude-code" ? path.join(w.home, ".claude", "settings.json") : path.join(codexDir(w), "hooks.json");
}

export function mcpFile(w: WiringInputs, runtime: string): string {
  if (runtime === "claude-code") return path.join(w.home, ".claude.json");
  if (runtime === "codex") return path.join(codexDir(w), "config.toml");
  const p = resolveClientPath(runtime, pathCtx(w));
  if (!p) throw new Error(`no MCP config path for ${runtime}`);
  return p;
}

export function mcpEntry(w: WiringInputs, runtime: string): ServerEntry {
  return {
    command: w.mcpServer.command,
    args: [...w.mcpServer.args],
    env: {
      MEMORY_DATABASE_URL_FILE: w.serviceUrlFile,
      MEMORY_GATEWAY_CREDENTIAL_FILE: w.credentialFile(runtime),
      MEMORY_GATEWAY_AUDIENCE: `mcp.${runtime}`,
    },
  };
}

// ── hooks (Claude Code settings.json, Codex hooks.json) ──────────────────

interface HookCommand { type?: string; command?: string; [k: string]: unknown }
interface HookGroup { matcher?: string; hooks?: HookCommand[]; [k: string]: unknown }

const OUR_HOOK = /(?:^|[\s/"'])(?:mycobrain-memory|memory-cli\/main\.js)["']?\s+hook\s+(session-start|prompt|session-end)\b/;

export function hookEvent(command: string): string | null {
  return OUR_HOOK.exec(command)?.[1] ?? null;
}

function parseObject(text: string | null, file: string): Record<string, unknown> {
  if (!text || !text.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`${file} is not valid JSON (${(err as Error).message}); fix it or move it aside, then run setup again`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error(`${file} must hold a JSON object`);
  return parsed as Record<string, unknown>;
}

// ── keeping a JSON file's own formatting ─────────────────────────────────

export interface JsonStyle {
  /** Indent unit ("  ", "    ", "\t"), or "" for a one-line document. */
  indent: string;
  eol: "\n" | "\r\n";
  trailingNewline: boolean;
}

/** How a JSON document is laid out, so a rewrite can keep it. A new file gets two spaces. */
export function jsonStyle(text: string | null): JsonStyle {
  if (!text || !text.trim()) return { indent: "  ", eol: "\n", trailingNewline: true };
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const trailingNewline = /\n$/.test(text);
  const body = text.trim();
  if (!body.includes("\n")) return { indent: "", eol, trailingNewline };
  const m = /\n([ \t]+)\S/.exec(body);
  return { indent: m ? m[1] : "  ", eol, trailingNewline };
}

/** Serialize `value` the way `style` says. Key order is the object's own. */
export function stringifyLike(value: unknown, style: JsonStyle): string {
  let out = JSON.stringify(value, null, style.indent || undefined);
  if (style.eol === "\r\n") out = out.replace(/\n/g, "\r\n");
  return style.trailingNewline ? out + style.eol : out;
}

/**
 * `text` (a JSON document we produced) laid out like `like`, the file as it
 * was. Every value that did not change keeps its original bytes, so a compact
 * `"permissions": { "allow": [...] }` or a one-line hook stays as the user
 * wrote it; an object or array that changed keeps its one-line or multi-line
 * shape, and only new values are written fresh in the file's indent. Non-JSON
 * text is returned as it is.
 */
export function restyleJson(text: string | null, like: string | null): string | null {
  if (text === null || like === null) return text;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return text;
  }
  const style = jsonStyle(like);
  let root: SpanNode;
  try {
    root = parseSpans(like);
  } catch {
    return stringifyLike(value, style);
  }
  const body = renderLike(like, root, value, 0, { ...style, spaced: /"\s*:\s/.test(like) });
  return style.trailingNewline ? body + style.eol : body;
}

// A JSON value with where it sits in the original text.
type SpanNode =
  | { kind: "object"; start: number; end: number; value: unknown; members: Array<{ key: string; node: SpanNode }> }
  | { kind: "array"; start: number; end: number; value: unknown; items: SpanNode[] }
  | { kind: "scalar"; start: number; end: number; value: unknown };

/** Parse JSON text into value nodes with their spans. Throws on anything JSON.parse would refuse. */
function parseSpans(text: string): SpanNode {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\r\n".includes(text[i])) i++; };
  const fail = (): never => { throw new Error(`bad JSON at ${i}`); };
  const str = (): string => {
    const start = i;
    if (text[i] !== '"') fail();
    i++;
    while (i < text.length && text[i] !== '"') i += text[i] === "\\" ? 2 : 1;
    if (i >= text.length) fail();
    i++;
    return JSON.parse(text.slice(start, i)) as string;
  };
  const value = (): SpanNode => {
    ws();
    const start = i;
    const c = text[i];
    if (c === "{") {
      i++;
      const members: Array<{ key: string; node: SpanNode }> = [];
      ws();
      if (text[i] === "}") { i++; return { kind: "object", start, end: i, value: {}, members }; }
      for (;;) {
        ws();
        const key = str();
        ws();
        if (text[i] !== ":") fail();
        i++;
        members.push({ key, node: value() });
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "}") { i++; break; }
        fail();
      }
      return { kind: "object", start, end: i, value: JSON.parse(text.slice(start, i)), members };
    }
    if (c === "[") {
      i++;
      const items: SpanNode[] = [];
      ws();
      if (text[i] === "]") { i++; return { kind: "array", start, end: i, value: [], items }; }
      for (;;) {
        items.push(value());
        ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i] === "]") { i++; break; }
        fail();
      }
      return { kind: "array", start, end: i, value: JSON.parse(text.slice(start, i)), items };
    }
    if (c === '"') {
      str();
    } else {
      while (i < text.length && !",]} \t\r\n".includes(text[i])) i++;
      if (i === start) fail();
    }
    return { kind: "scalar", start, end: i, value: JSON.parse(text.slice(start, i)) };
  };
  const root = value();
  ws();
  if (i !== text.length) fail();
  return root;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

type RenderStyle = JsonStyle & { spaced: boolean };

/** A fresh value at `depth`, in the file's indent; on one line when `inline`, spaced like the file. */
function freshLike(v: unknown, depth: number, style: RenderStyle, inline: boolean): string {
  if (inline || !style.indent) {
    return style.spaced ? JSON.stringify(v, null, 1).replace(/([[{])\n\s*/g, "$1 ").replace(/\n\s*([\]}])/g, " $1").replace(/\n\s*/g, " ") : JSON.stringify(v);
  }
  return JSON.stringify(v, null, style.indent).replace(/\n/g, style.eol + style.indent.repeat(depth));
}

function renderLike(text: string, node: SpanNode | null, v: unknown, depth: number, style: RenderStyle, inline = false): string {
  if (node && isDeepStrictEqualJson(node.value, v)) return text.slice(node.start, node.end);
  if (!node || node.kind === "scalar" || (node.kind === "object" ? !isPlainObject(v) : !Array.isArray(v))) {
    return freshLike(v, depth, style, inline);
  }
  const slice = text.slice(node.start, node.end);
  const hasParts = node.kind === "object" ? node.members.length > 0 : node.items.length > 0;
  // One line stays one line; an empty {} or [] in a multi-line file opens up.
  const oneLine = inline || !style.indent || (!slice.includes("\n") && hasParts);
  const parts: string[] = [];
  if (node.kind === "object") {
    const byKey = new Map(node.members.map((m) => [m.key, m.node]));
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val === undefined) continue;
      parts.push(`${JSON.stringify(k)}${oneLine && !(hasParts ? /":\s/.test(slice) : style.spaced) ? ":" : ": "}${renderLike(text, byKey.get(k) ?? null, val, depth + 1, style, oneLine)}`);
    }
  } else {
    (v as unknown[]).forEach((val, n) => parts.push(renderLike(text, node.items[n] ?? null, val, depth + 1, style, oneLine)));
  }
  const [open, close] = node.kind === "object" ? ["{", "}"] : ["[", "]"];
  if (!parts.length) return open + close;
  if (oneLine) {
    const pad = (hasParts ? slice[1] === " " : style.spaced) ? " " : "";
    const sep = (hasParts && slice.includes(",") ? /,\s/.test(slice) : style.spaced) ? ", " : ",";
    return `${open}${pad}${parts.join(sep)}${pad}${close}`;
  }
  const inner = style.eol + style.indent.repeat(depth + 1);
  return `${open}${inner}${parts.join("," + inner)}${style.eol}${style.indent.repeat(depth)}${close}`;
}

function sameJson(a: string, b: string): boolean {
  try {
    return isDeepStrictEqualJson(JSON.parse(a), JSON.parse(b));
  } catch {
    return false;
  }
}

/** Deep equality for parsed JSON, ignoring key order. */
function isDeepStrictEqualJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => isDeepStrictEqualJson(v, bb[i]));
  }
  const ka = Object.keys(a as object);
  const kb = Object.keys(b as object);
  return ka.length === kb.length
    && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k)
      && isDeepStrictEqualJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export function sha256(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

/**
 * Add our three hooks to a settings/hooks JSON document. An identical command
 * already there is left alone; one of ours with a different command (an older
 * path) is updated in place, so re-running never duplicates a hook. Everything
 * else in the document is kept as it was.
 */
export function mergeHooks(existing: string | null, runtime: "claude-code" | "codex", command: string, file = "settings"):
  { text: string; commands: string[]; changed: boolean } {
  const root = parseObject(existing, file);
  const snippet = hookSnippet(runtime, command) as { hooks: Record<string, HookGroup[]> };
  const hooks = (root.hooks && typeof root.hooks === "object" && !Array.isArray(root.hooks) ? root.hooks : {}) as Record<string, unknown>;
  const commands: string[] = [];
  for (const [event, groups] of Object.entries(snippet.hooks)) {
    const ours = groups[0].hooks?.[0] as HookCommand;
    const wanted = String(ours.command);
    commands.push(wanted);
    const list = Array.isArray(hooks[event]) ? (hooks[event] as HookGroup[]) : [];
    const sub = hookEvent(wanted);
    let found = false;
    for (const g of list) {
      for (const h of g.hooks ?? []) {
        if (typeof h.command !== "string" || hookEvent(h.command) !== sub) continue;
        if (found) continue;
        found = true;
        if (h.command !== wanted) h.command = wanted;
      }
    }
    if (!found) list.push(groups[0]);
    hooks[event] = list;
  }
  root.hooks = hooks;
  const text = JSON.stringify(root, null, 2) + "\n";
  return { text, commands, changed: !existing || JSON.stringify(parseObject(existing, file)) !== JSON.stringify(root) };
}

/** Remove the given hook commands; drop groups, events and the hooks key that end up empty. */
export function removeHooks(existing: string | null, commands: string[], file = "settings"): { text: string | null; changed: boolean } {
  if (!existing) return { text: existing, changed: false };
  const root = parseObject(existing, file);
  const hooks = root.hooks as Record<string, HookGroup[]> | undefined;
  if (!hooks || typeof hooks !== "object") return { text: existing, changed: false };
  const drop = new Set(commands);
  let changed = false;
  for (const event of Object.keys(hooks)) {
    if (!Array.isArray(hooks[event])) continue;
    const list = hooks[event];
    const kept: HookGroup[] = [];
    let removedHere = false;
    for (const g of list) {
      const before = g.hooks?.length ?? 0;
      const remaining = (g.hooks ?? []).filter((h) => !(typeof h.command === "string" && drop.has(h.command)));
      if (remaining.length !== before) removedHere = true;
      if (remaining.length || before === 0) kept.push(remaining.length === before ? g : { ...g, hooks: remaining });
    }
    if (!removedHere) continue; // an event setup never touched stays exactly as it was, empty or not
    changed = true;
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (!changed) return { text: existing, changed: false };
  if (!Object.keys(hooks).length) delete root.hooks;
  return { text: JSON.stringify(root, null, 2) + "\n", changed: true };
}

// ── Codex `[features] hooks = true` ──────────────────────────────────────

const HEADER = /^\s*\[/;
const FEATURES_HEADER = /^\s*\[\s*features\s*\]\s*(#.*)?$/;
const HOOKS_KEY = /^\s*hooks\s*=\s*(\S+)/;

export function featureState(text: string | null): FeatureState {
  if (text === null) return "absent-file";
  if (/^\s*features\s*=\s*\{/m.test(text) || /^\s*features\.hooks\s*=/m.test(text)) return "unmanaged";
  const lines = text.split("\n");
  const start = lines.findIndex((l) => FEATURES_HEADER.test(l));
  if (start === -1) return "absent-table";
  for (let i = start + 1; i < lines.length && !HEADER.test(lines[i]); i++) {
    const m = HOOKS_KEY.exec(lines[i]);
    if (m) return m[1] === "true" ? "true" : "false";
  }
  return "absent-key";
}

/** Turn Codex hooks on, changing as little of the file as possible. */
export function enableCodexHooks(text: string | null): { text: string | null; previous: FeatureState } {
  const previous = featureState(text);
  const src = text ?? "";
  if (previous === "true" || previous === "unmanaged") return { text, previous };
  const lines = src.split("\n");
  if (previous === "absent-file" || previous === "absent-table") {
    // Root-level keys must stay above the first table, so the new table goes at the end.
    const base = src === "" ? "" : src + (src.endsWith("\n") ? "\n" : "\n\n");
    return { text: `${base}[features]\nhooks = true\n`, previous };
  }
  const start = lines.findIndex((l) => FEATURES_HEADER.test(l));
  if (previous === "absent-key") {
    lines.splice(start + 1, 0, "hooks = true");
    return { text: lines.join("\n"), previous };
  }
  for (let i = start + 1; i < lines.length && !HEADER.test(lines[i]); i++) {
    if (HOOKS_KEY.test(lines[i])) {
      lines[i] = lines[i].replace(/=\s*\S+/, "= true");
      break;
    }
  }
  return { text: lines.join("\n"), previous };
}

/** Put the features table back the way `enableCodexHooks` found it. */
export function restoreCodexHooks(text: string | null, previous: FeatureState): { text: string | null; changed: boolean } {
  if (text === null || previous === "true" || previous === "unmanaged") return { text, changed: false };
  const lines = text.split("\n");
  const start = lines.findIndex((l) => FEATURES_HEADER.test(l));
  if (start === -1) return { text, changed: false };
  let keyLine = -1;
  let end = start + 1;
  for (; end < lines.length && !HEADER.test(lines[end]); end++) if (keyLine === -1 && HOOKS_KEY.test(lines[end])) keyLine = end;
  if (keyLine === -1) return { text, changed: false };
  if (previous === "false") {
    lines[keyLine] = lines[keyLine].replace(/=\s*\S+/, "= false");
    return { text: lines.join("\n"), changed: true };
  }
  lines.splice(keyLine, 1);
  end--;
  if (previous === "absent-table" || previous === "absent-file") {
    const body = lines.slice(start + 1, end).filter((l) => l.trim() !== "");
    if (!body.length) {
      let from = start;
      // The blank line enableCodexHooks put before the table goes with it.
      if (from > 0 && lines[from - 1].trim() === "" && end >= lines.length - 1) from--;
      lines.splice(from, end - from);
    }
  }
  let out = lines.join("\n");
  if (out.trim() === "") out = "";
  else if (!out.endsWith("\n")) out += "\n";
  return { text: out, changed: true };
}

// ── planning ──────────────────────────────────────────────────────────────

export type ReadFile = (file: string) => string | null;

export function readFileOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function previousEntry(text: string | null, name: string): unknown | null {
  if (!text || !text.trim()) return null;
  try {
    const root = JSON.parse(text) as { mcpServers?: Record<string, unknown> };
    return root.mcpServers?.[name] ?? null;
  } catch {
    return null;
  }
}

function codexPreviousBlock(text: string | null, name: string): string | null {
  if (!text) return null;
  const removed = removeCodexBlock(text, name);
  if (!removed.changed) return null;
  // What removal took away, minus our own marker.
  const before = text.split("\n");
  const after = new Set((removed.text ?? "").split("\n"));
  const block = before.filter((l) => !after.has(l) && l !== CODEX_BLOCK_MARKER).join("\n").trim();
  return block ? block + "\n" : null;
}

/** Every file change the wiring needs, computed from current contents. Changes nothing. */
export function planWiring(w: WiringInputs, read: ReadFile = readFileOrNull): FileChange[] {
  const changes: FileChange[] = [];
  const pending = new Map<string, string | null>();
  const current = (file: string) => (pending.has(file) ? (pending.get(file) as string | null) : read(file));
  const stage = (c: FileChange) => {
    pending.set(c.file, c.after);
    if (c.before !== c.after || c.cli) changes.push(c);
  };

  for (const runtime of w.runtimes) {
    if (w.hooks && (runtime === "claude-code" || runtime === "codex")) {
      const file = hookFile(w, runtime);
      const before = current(file);
      const merged = mergeHooks(before, runtime, w.hookCommand, file);
      stage({
        file, runtime, before, after: merged.changed ? restyleJson(merged.text, before) : before,
        label: runtime === "claude-code" ? "Claude Code hooks (SessionStart, UserPromptSubmit, SessionEnd)" : "Codex hooks",
        entry: { kind: "hooks", runtime, file, commands: merged.commands, createdFile: before === null },
      });
      if (runtime === "codex") {
        const cfg = path.join(codexDir(w), "config.toml");
        const b = current(cfg);
        const en = enableCodexHooks(b);
        stage({
          file: cfg, runtime, before: b, after: en.text,
          label: en.previous === "unmanaged"
            ? "Codex hooks feature (set inline in config.toml; check that it enables hooks)"
            : "Codex `[features] hooks = true`",
          entry: { kind: "codex-feature", file: cfg, previous: en.previous, createdFile: b === null },
        });
      }
    }
    if (!w.mcp) continue;
    const file = mcpFile(w, runtime);
    const before = current(file);
    const entry = mcpEntry(w, runtime);
    if (runtime === "codex") {
      const up = upsertCodexBlock(before, entry, MCP_SERVER_NAME);
      stage({
        file, runtime, before, after: up.changed ? up.text : before, label: `Codex MCP server ${MCP_SERVER_NAME}`,
        entry: { kind: "codex-mcp", runtime, file, name: MCP_SERVER_NAME, previousBlock: codexPreviousBlock(before, MCP_SERVER_NAME), createdFile: before === null },
      });
      continue;
    }
    const merged = mergeMcpServers(before, { databaseUrl: "", apiKey: "" }, entry, MCP_SERVER_NAME);
    const prev = previousEntry(before, MCP_SERVER_NAME);
    const same = prev !== null && JSON.stringify(withoutStdioType(prev)) === JSON.stringify(entry);
    const label = `${runtime} MCP server ${MCP_SERVER_NAME}`;
    if (runtime === "claude-code" && w.claudeCli) {
      if (same) continue;
      stage({
        file, runtime, before, after: merged, label: `${label} (via \`claude mcp add-json --scope user\`)`,
        entry: { kind: "mcp-json", runtime, file, name: MCP_SERVER_NAME, previous: prev, createdFile: before === null, via: "claude-cli" },
        cli: {
          add: ["mcp", "add-json", "--scope", "user", MCP_SERVER_NAME, JSON.stringify({ type: "stdio", ...entry })],
          remove: prev !== null ? ["mcp", "remove", "--scope", "user", MCP_SERVER_NAME] : null,
        },
      });
      continue;
    }
    stage({
      file, runtime, before, after: same ? before : restyleJson(merged, before), label,
      entry: { kind: "mcp-json", runtime, file, name: MCP_SERVER_NAME, previous: prev, createdFile: before === null, via: "file" },
    });
  }
  return changes;
}

/** `claude mcp add-json` stores `type: "stdio"`; for comparison that is the same entry. */
function withoutStdioType(v: unknown): unknown {
  if (!v || typeof v !== "object" || Array.isArray(v)) return v;
  const { type, ...rest } = v as Record<string, unknown>;
  return type === "stdio" ? rest : v;
}

// ── diff for the confirmation summary ────────────────────────────────────

const SECRETISH = /(key|token|secret|password|passwd|credential|auth|database_url|_url|dsn)/i;

/** Mask values that look secret, so a summary never prints another tool's key. */
export function redactLine(line: string): string {
  let out = line.replace(/(:\/\/[^:@/\s"]+):[^@\s"]*@/g, "$1:***@");
  out = out.replace(/^(\s*"?)([A-Za-z0-9_.-]+)("?\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*')(,?\s*)$/, (m, a, k, sep, v, tail) =>
    SECRETISH.test(k) && !/_FILE$/i.test(k) && !/AUDIENCE/i.test(k) ? `${a}${k}${sep}"***"${tail}` : m);
  return out;
}

/** A compact line diff: common head and tail trimmed, then an LCS over what is left. */
export function lineDiff(before: string | null, after: string | null, maxLines = 60): string[] {
  const a = before === null ? [] : before.replace(/\n$/, "").split("\n");
  const b = after === null ? [] : after.replace(/\n$/, "").split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const am = a.slice(head, a.length - tail);
  const bm = b.slice(head, b.length - tail);
  const out: string[] = [];
  if (am.length * bm.length > 4_000_000) {
    for (const l of am) out.push(`- ${redactLine(l)}`);
    for (const l of bm) out.push(`+ ${redactLine(l)}`);
  } else {
    const n = am.length;
    const m = bm.length;
    const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = am[i] === bm[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
    let i = 0;
    let j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && am[i] === bm[j]) { i++; j++; continue; }
      if (j < m && (i >= n || dp[i][j + 1] >= dp[i + 1][j])) out.push(`+ ${redactLine(bm[j++])}`);
      else out.push(`- ${redactLine(am[i++])}`);
    }
  }
  const shown = out;
  if (shown.length > maxLines) return [...shown.slice(0, maxLines), `  ... ${shown.length - maxLines} more line(s)`];
  return shown;
}

export function describeChange(c: FileChange, home: string): string[] {
  const where = c.file.startsWith(home + path.sep) ? `~${c.file.slice(home.length)}` : c.file;
  const lines = [`${c.label}`, `  ${c.before === null ? "create" : "edit  "} ${where}${c.cli ? "  (written by the claude CLI)" : ""}`];
  for (const l of lineDiff(c.before, c.after)) lines.push(`    ${l}`);
  return lines;
}

// ── applying, with backups and the manifest ──────────────────────────────

export function backupStamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace("T", "-").replace(/\.(\d+)Z$/, "$1Z");
}

/** Copy `file` to `<file>.mycobrain-backup-<stamp>`, readable by the owner only (it may hold other tools' keys). */
export function backupFile(file: string, now: Date): string | null {
  if (!fs.existsSync(file)) return null;
  let target = `${file}.mycobrain-backup-${backupStamp(now)}`;
  for (let n = 1; fs.existsSync(target); n++) target = `${file}.mycobrain-backup-${backupStamp(now)}-${n}`;
  fs.copyFileSync(file, target);
  fs.chmodSync(target, 0o600);
  return target;
}

/** Atomic write that keeps an existing file's mode (new files: 0644, or 0600 when `secret`). */
export function writeFilePreservingMode(file: string, text: string, secret = false): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let mode = secret ? 0o600 : 0o644;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch {
    // new file
  }
  const tmp = `${file}.${process.pid}.mycobrain.tmp`;
  fs.writeFileSync(tmp, text, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

export function manifestPath(configDirectory: string): string {
  return path.join(configDirectory, MANIFEST_FILE);
}

export function loadManifest(configDirectory: string): Manifest {
  const text = readFileOrNull(manifestPath(configDirectory));
  if (!text) return { version: 1, updatedAt: new Date(0).toISOString(), entries: [] };
  const parsed = JSON.parse(text) as Manifest;
  return { ...parsed, entries: parsed.entries ?? [] };
}

export function saveManifest(configDirectory: string, m: Manifest): void {
  fs.mkdirSync(configDirectory, { recursive: true, mode: 0o700 });
  writeFilePreservingMode(manifestPath(configDirectory), JSON.stringify(m, null, 2) + "\n", true);
  fs.chmodSync(manifestPath(configDirectory), 0o600);
}

function entryKey(e: ManifestEntry): string {
  return `${e.kind}|${e.file}|${"runtime" in e ? e.runtime : ""}`;
}

/** Merge new entries into the manifest, keeping what the first install found (previous values, created files). */
export function recordEntries(m: Manifest, entries: ManifestEntry[], now: Date): Manifest {
  const byKey = new Map(m.entries.map((e) => [entryKey(e), e]));
  for (const e of entries) {
    const old = byKey.get(entryKey(e));
    if (!old) {
      byKey.set(entryKey(e), e);
      continue;
    }
    if (old.kind === "hooks" && e.kind === "hooks") {
      byKey.set(entryKey(e), { ...e, commands: [...new Set([...old.commands, ...e.commands])], createdFile: old.createdFile });
    } else if (old.kind === "codex-feature" && e.kind === "codex-feature") {
      byKey.set(entryKey(e), { ...e, previous: old.previous, createdFile: old.createdFile });
    } else if (old.kind === "mcp-json" && e.kind === "mcp-json") {
      byKey.set(entryKey(e), { ...e, previous: old.previous, createdFile: old.createdFile });
    } else if (old.kind === "codex-mcp" && e.kind === "codex-mcp") {
      byKey.set(entryKey(e), { ...e, previousBlock: old.previousBlock, createdFile: old.createdFile });
    } else {
      byKey.set(entryKey(e), e);
    }
  }
  return { ...m, version: 1, updatedAt: now.toISOString(), entries: [...byKey.values()] };
}

/** Keep the first original seen for each file: a later run backs up a file setup already edited. */
export function recordOriginals(m: Manifest, originals: Record<string, OriginalFile>): Manifest {
  return { ...m, originals: { ...originals, ...(m.originals ?? {}) } };
}

export type RunCommand = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr: string };

export interface ApplyResult {
  written: string[];
  backups: string[];
  notes: string[];
  /** For each file that existed: its backup and the SHA-256 of the bytes backed up. */
  originals: Record<string, OriginalFile>;
}

/** Write each change: back up, then write (or run the claude CLI). */
export function applyChanges(changes: FileChange[], now: Date, run: RunCommand): ApplyResult {
  const res: ApplyResult = { written: [], backups: [], notes: [], originals: {} };
  const backedUp = new Set<string>();
  for (const c of changes) {
    if (!backedUp.has(c.file)) {
      const b = backupFile(c.file, now);
      if (b) {
        res.backups.push(b);
        res.originals[c.file] = { backup: b, sha256: sha256(fs.readFileSync(b, "utf8")) };
      }
      backedUp.add(c.file);
    }
    if (c.cli) {
      if (c.cli.remove) run("claude", c.cli.remove);
      const r = run("claude", c.cli.add);
      if (r.status === 0) {
        res.written.push(c.file);
        continue;
      }
      res.notes.push(`claude mcp add-json failed (${(r.stderr || r.stdout).trim().split("\n")[0] ?? "no output"}); edited ${c.file} directly instead`);
      if (c.entry.kind === "mcp-json") c.entry.via = "file";
      const fresh = readFileOrNull(c.file);
      const merged = mergeMcpServers(fresh, { databaseUrl: "", apiKey: "" }, JSON.parse(c.cli.add[c.cli.add.length - 1]) as ServerEntry, MCP_SERVER_NAME);
      writeFilePreservingMode(c.file, merged);
      res.written.push(c.file);
      continue;
    }
    if (c.after === null) continue;
    writeFilePreservingMode(c.file, c.after);
    res.written.push(c.file);
  }
  return res;
}

// ── uninstall ─────────────────────────────────────────────────────────────

/** The changes that undo a manifest's entries, against current file contents. */
export function planUninstall(m: Manifest, read: ReadFile = readFileOrNull, claudeCli = false): FileChange[] {
  const out: FileChange[] = [];
  const pending = new Map<string, string | null>();
  const current = (file: string) => (pending.has(file) ? (pending.get(file) as string | null) : read(file));
  const stage = (c: FileChange) => {
    pending.set(c.file, c.after);
    if (c.before !== c.after || c.cli) out.push(c);
  };
  // Reverse order: the last thing added is the first taken out.
  for (const e of [...m.entries].reverse()) {
    const before = current(e.file);
    if (before === null) continue;
    let after: string | null = before;
    let label = "";
    let cli: FileChange["cli"];
    if (e.kind === "hooks") {
      after = removeHooks(before, e.commands, e.file).text;
      label = `${e.runtime} hooks`;
    } else if (e.kind === "codex-feature") {
      after = restoreCodexHooks(before, e.previous).text;
      label = "Codex hooks feature";
    } else if (e.kind === "codex-mcp") {
      after = removeCodexBlock(before, e.name).text ?? "";
      if (e.previousBlock) after = (after ? after + (after.endsWith("\n") ? "\n" : "\n\n") : "") + e.previousBlock;
      label = `Codex MCP server ${e.name}`;
    } else if (e.kind === "mcp-json") {
      const removed = removeMcpServer(before, e.name);
      after = removed.text;
      if (e.previous !== null && after !== null) {
        after = mergeMcpServers(after, { databaseUrl: "", apiKey: "" }, e.previous as ServerEntry, e.name);
      }
      label = `${e.runtime} MCP server ${e.name}`;
      if (e.via === "claude-cli" && claudeCli && removed.changed) {
        cli = {
          remove: ["mcp", "remove", "--scope", "user", e.name],
          add: e.previous !== null ? ["mcp", "add-json", "--scope", "user", e.name, JSON.stringify(e.previous)] : [],
        };
      }
    }
    // A file setup created and that is now empty of anything else goes away.
    if (e.createdFile && after !== null && isEmptyDoc(after)) after = null;
    stage({ file: e.file, runtime: "runtime" in e ? e.runtime : "codex", label, before, after, entry: e, cli });
  }
  // Each JSON file once more, as a whole: if what is left equals the file as it
  // was before setup, write those exact bytes back; otherwise keep the file's
  // current layout (indentation, line endings, final newline, key order).
  const last = new Map<string, FileChange>();
  for (const c of out) last.set(c.file, c);
  for (const [file, c] of last) {
    if (c.cli || c.after === null || !/\.json$/i.test(file)) continue;
    const original = m.originals?.[file];
    const bytes = original ? read(original.backup) : null;
    if (original && bytes !== null && sha256(bytes) === original.sha256 && sameJson(c.after, bytes)) {
      c.after = bytes;
      c.verbatim = { backup: original.backup };
    } else {
      c.after = restyleJson(c.after, read(file));
    }
  }
  return out.filter((c) => c.before !== c.after || c.cli || c.verbatim);
}

function isEmptyDoc(text: string): boolean {
  const t = text.trim();
  if (t === "") return true;
  try {
    const v = JSON.parse(t) as unknown;
    if (v && typeof v === "object" && !Array.isArray(v)) {
      const keys = Object.keys(v as Record<string, unknown>);
      if (!keys.length) return true;
      if (keys.length === 1 && keys[0] === "mcpServers") {
        const s = (v as { mcpServers: unknown }).mcpServers;
        return Boolean(s && typeof s === "object" && !Object.keys(s as object).length);
      }
    }
  } catch {
    // TOML or other text with content
  }
  return false;
}

/** The file a `<file>.mycobrain-backup-<stamp>` backup was taken of. */
export function backupTarget(backup: string): string | null {
  const at = backup.lastIndexOf(".mycobrain-backup-");
  return at > 0 ? backup.slice(0, at) : null;
}

/**
 * After an uninstall, sort setup's backups. A file now back to exactly what it
 * was before setup first touched it (same SHA-256 as the recorded original, or
 * absent again when setup created it) needs none of its backups: they are
 * removed. Every other backup is kept, because the file differs and the
 * backup may be the only copy of something.
 */
export function settleBackups(m: Manifest, backups: string[], read: ReadFile = readFileOrNull): { removed: string[]; kept: string[] } {
  const removed: string[] = [];
  const kept: string[] = [];
  const byFile = new Map<string, string[]>();
  for (const b of [...new Set(backups)]) {
    if (read(b) === null) continue; // already gone
    const file = backupTarget(b);
    if (!file) {
      kept.push(b);
      continue;
    }
    byFile.set(file, [...(byFile.get(file) ?? []), b]);
  }
  for (const [file, list] of byFile) {
    const original = m.originals?.[file];
    const current = read(file);
    const restored = original
      ? current !== null && sha256(current) === original.sha256
      : current === null && m.entries.some((e) => e.file === file && e.createdFile);
    if (!restored) {
      kept.push(...list);
      continue;
    }
    for (const b of list) {
      fs.rmSync(b, { force: true });
      removed.push(b);
    }
  }
  return { removed, kept };
}

/** Apply uninstall changes: back up, then write, delete, or run the claude CLI. */
export function applyUninstall(changes: FileChange[], now: Date, run: RunCommand): ApplyResult {
  const res: ApplyResult = { written: [], backups: [], notes: [], originals: {} };
  const backedUp = new Set<string>();
  // A file restored byte for byte needs no new backup: what it held beyond the
  // original was only setup's own entries.
  const verbatim = new Set(changes.filter((c) => c.verbatim).map((c) => c.file));
  for (const c of changes) {
    if (!backedUp.has(c.file) && !verbatim.has(c.file)) {
      const b = backupFile(c.file, now);
      if (b) res.backups.push(b);
      backedUp.add(c.file);
    }
    if (c.cli) {
      const r = c.cli.remove ? run("claude", c.cli.remove) : { status: 0, stdout: "", stderr: "" };
      const ok = r.status === 0 && (!c.cli.add.length || run("claude", c.cli.add).status === 0);
      if (ok) {
        res.written.push(c.file);
        continue;
      }
      res.notes.push(`claude mcp remove failed; edited ${c.file} directly instead`);
    }
    if (c.after === null) fs.rmSync(c.file, { force: true });
    else writeFilePreservingMode(c.file, c.after);
    res.written.push(c.file);
    if (c.verbatim && c.after !== null && readFileOrNull(c.verbatim.backup) === c.after) {
      // The file is its backup again; the copy is redundant.
      fs.rmSync(c.verbatim.backup, { force: true });
      res.notes.push(`restored ${c.file} byte for byte; removed ${c.verbatim.backup}`);
    }
  }
  return res;
}
