/**
 * Structured worker logs that cannot carry memory content.
 *
 * A worker log is the file people paste into an issue, so it must never hold
 * what the store holds: no fact text, no transcript text, no model output, no
 * proposal rationale. The type below is the guard. A field is a number, a
 * boolean, null, or a short token (a task name, an outcome, an error kind), and
 * a string field is cut to 120 characters and scrubbed of anything that looks
 * like a password. Callers pass counts and kinds; they never pass content, and
 * a test drives the whole worker with known fact text and checks the log for it.
 */
import fs from "node:fs";
import path from "node:path";
import { ensurePrivateDir } from "../files.js";

export type LogValue = string | number | boolean | null;
export type LogFields = Record<string, LogValue | Record<string, number>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

const MAX_STRING = 120;

/** A short, single-line token with secrets removed. */
export function scrub(value: string): string {
  const line = value.split("\n")[0] ?? "";
  return line
    .replace(/(password|pwd|token|key|secret)\s*[=:]\s*\S+/gi, "$1=***")
    .replace(/:\/\/([^:@/\s]+):[^@\s]*@/g, "://$1:***@")
    .slice(0, MAX_STRING);
}

function clean(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") out[key] = scrub(value);
    else if (value && typeof value === "object") {
      const counts: Record<string, number> = {};
      for (const [k, v] of Object.entries(value)) if (typeof v === "number") counts[k] = v;
      out[key] = counts;
    } else out[key] = value;
  }
  return out;
}

export function makeLogger(sink: (line: string) => void, base: LogFields = {}): Logger {
  const emit = (level: string, event: string, fields: LogFields = {}) => {
    sink(JSON.stringify({ at: new Date().toISOString(), level, event, ...clean(base), ...clean(fields) }));
  };
  return {
    info: (e, f) => emit("info", e, f),
    warn: (e, f) => emit("warn", e, f),
    error: (e, f) => emit("error", e, f),
  };
}

/** Append-only JSON lines file, private to the user. */
export function fileSink(file: string): (line: string) => void {
  ensurePrivateDir(path.dirname(file));
  return (line) => {
    try {
      fs.appendFileSync(file, line + "\n", { mode: 0o600 });
    } catch {
      // A log that cannot be written must not stop the worker.
    }
  };
}

export const silentLogger: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
