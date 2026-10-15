/**
 * The JSON an agent runtime hands a hook on stdin, normalized.
 *
 * Claude Code sends snake_case fields: session_id, prompt, transcript_path,
 * cwd, hook_event_name, reason. Codex's hooks send the same core fields; its
 * older notify payloads use thread-id / input-messages instead. Anything
 * unreadable becomes an empty payload: a hook never fails on its input.
 */
export interface HookPayload {
  session: string | null;
  prompt: string | null;
  transcriptPath: string | null;
  cwd: string | null;
  reason: string | null;
  event: string | null;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v : null;
}

function first(obj: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const v = str(obj[key]);
    if (v) return v;
  }
  return null;
}

function promptFromMessages(v: unknown): string | null {
  if (!Array.isArray(v) || !v.length) return null;
  const last = v[v.length - 1];
  if (typeof last === "string") return str(last);
  if (last && typeof last === "object") {
    const content = (last as Record<string, unknown>).content ?? (last as Record<string, unknown>).text;
    if (typeof content === "string") return str(content);
  }
  return null;
}

export function parseHookPayload(raw: string): HookPayload {
  const empty: HookPayload = { session: null, prompt: null, transcriptPath: null, cwd: null, reason: null, event: null };
  if (!raw || !raw.trim()) return empty;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return empty;
  const o = obj as Record<string, unknown>;
  return {
    session: first(o, ["session_id", "thread_id", "thread-id", "conversation_id", "sessionId", "threadId"]),
    prompt: first(o, ["prompt", "user_prompt", "userPrompt"])
      ?? promptFromMessages(o["input-messages"] ?? o.input_messages),
    transcriptPath: first(o, ["transcript_path", "transcript-path", "transcriptPath", "rollout_path"]),
    cwd: first(o, ["cwd", "working_directory"]),
    reason: first(o, ["reason", "source"]),
    event: first(o, ["hook_event_name", "type", "event"]),
  };
}
