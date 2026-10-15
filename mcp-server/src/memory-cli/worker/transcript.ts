/**
 * Turning a finished agent transcript into the dialogue worth reading.
 *
 * Both runtimes write one JSON object per line:
 *
 *   Claude Code  {"type":"user"|"assistant","message":{"content": "..." | [blocks]}}
 *                blocks: {"type":"text","text":...}, tool_use, tool_result, thinking
 *   Codex        {"type":"response_item","payload":{"type":"message","role":"user"|"assistant",
 *                 "content":[{"type":"input_text"|"output_text","text":...}]}}
 *
 * Tool calls and their output are most of a transcript and almost none of its
 * meaning: a thousand lines of search output teach nothing the sentence
 * explaining the search does not. Dropping them is what keeps one extraction
 * inside one small-model call. The tail is kept because that is where a
 * session's conclusions are; the early turns are mostly searching.
 */
import fs from "node:fs";

export const MAX_DIALOGUE_CHARS = 80_000;

/** Every extraction prompt starts with this, so the harvester can recognize its own sessions. */
export const HARVEST_PROMPT_MARKER = "You are reading a finished transcript of an AI agent session";

// Machine scaffolding the human never wrote and the agent never concluded.
const SCAFFOLDING = [
  "<system-reminder>", "<persisted-output>", "<app-context>", "<environment_context>",
  "<user_instructions>", "<permissions instructions>", "# AGENTS.md instructions", "<command-name>",
  "<local-command-stdout>", "<command-message>", "Caveat: The messages below were generated",
];

export type Runtime = "claude-code" | "codex";

export interface Dialogue {
  /** "User: ..." / "Agent: ..." turns joined by blank lines, tail-trimmed. */
  text: string;
  turns: number;
  /** Characters the user typed (scaffolding excluded). Zero: nothing to learn from. */
  userChars: number;
  /** The transcript is one of the harvester's own extraction sessions. */
  isHarvestChild: boolean;
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object") {
      const b = block as Record<string, unknown>;
      // Text blocks only: tool_use, tool_result and thinking carry no "text" we want.
      if (typeof b.text === "string" && (b.type === undefined || /text$/.test(String(b.type)))) parts.push(b.text);
    }
  }
  return parts.filter((p) => p.trim()).join("\n");
}

interface Turn { role: "User" | "Agent"; text: string }

function turnOf(entry: Record<string, unknown>): Turn | null {
  const kind = entry.type;
  if (kind === "user" || kind === "assistant") {
    // Claude Code. Sidechains are subagent sessions recorded inline; their
    // conclusions reach the main thread anyway, and reading both counts one
    // finding twice.
    if (entry.isSidechain === true || entry.isMeta === true) return null;
    const message = entry.message;
    if (!message || typeof message !== "object") return null;
    return { role: kind === "user" ? "User" : "Agent", text: blockText((message as Record<string, unknown>).content) };
  }
  if (kind === "response_item") {
    // Codex.
    const payload = entry.payload;
    if (!payload || typeof payload !== "object") return null;
    const p = payload as Record<string, unknown>;
    if (p.type !== "message" || (p.role !== "user" && p.role !== "assistant")) return null;
    return { role: p.role === "user" ? "User" : "Agent", text: blockText(p.content) };
  }
  return null;
}

/** Parse transcript text (JSON lines from either runtime). Malformed lines are skipped. */
export function parseTranscript(raw: string, maxChars = MAX_DIALOGUE_CHARS): Dialogue {
  const turns: Turn[] = [];
  let firstUser: string | null = null;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const turn = turnOf(entry as Record<string, unknown>);
    if (!turn) continue;
    const text = turn.text.trim();
    if (!text || SCAFFOLDING.some((s) => text.startsWith(s))) continue;
    if (turn.role === "User" && firstUser === null) firstUser = text;
    turns.push({ role: turn.role, text });
  }
  const joined = turns.map((t) => `${t.role}: ${t.text}`).join("\n\n");
  return {
    text: joined.length > maxChars ? joined.slice(-maxChars) : joined,
    turns: turns.length,
    userChars: turns.filter((t) => t.role === "User").reduce((n, t) => n + t.text.length, 0),
    isHarvestChild: Boolean(firstUser && firstUser.startsWith(HARVEST_PROMPT_MARKER)),
  };
}

/** Read and parse a transcript file, or null when it cannot be read. */
export function readTranscript(file: string, maxChars = MAX_DIALOGUE_CHARS): Dialogue | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
  return parseTranscript(raw, maxChars);
}

/** A short, stable handle for the session a fact came from. */
export function sessionToken(session: string): string {
  const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/i.exec(session ?? "");
  if (uuid) return uuid[0].slice(0, 8).toLowerCase();
  const tail = (session || "unknown").replace(/[^A-Za-z0-9_-]/g, "").slice(-8);
  return tail || "unknown";
}
