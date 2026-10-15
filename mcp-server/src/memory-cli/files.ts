/**
 * Small file primitives shared by the outbox and the harvest queue: a
 * cross-process lock, atomic replacement, and append with fsync. Everything is
 * created private to the user (directories 0700, files 0600).
 */
import fs from "node:fs";
import path from "node:path";

export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Hold `<target>.lock` (a directory, because mkdir is atomic everywhere) while
 * `fn` runs. A lock older than `staleMs` belongs to a process that died
 * holding it and is broken. Critical sections here are a few file operations,
 * so a short wait is enough.
 */
export function withLock<T>(target: string, fn: () => T, opts: { waitMs?: number; staleMs?: number } = {}): T {
  const lock = `${target}.lock`;
  const waitMs = opts.waitMs ?? 3000;
  const staleMs = opts.staleMs ?? 15_000;
  ensurePrivateDir(path.dirname(lock));
  const started = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      try {
        const age = Date.now() - fs.statSync(lock).mtimeMs;
        if (age > staleMs) {
          fs.rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() - started > waitMs) throw new Error(`timed out waiting for lock ${lock}`);
      sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

/** Replace `file` with `content` so a reader sees the old bytes or the new, never half. */
export function writeAtomic(file: string, content: string): void {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

/** Append one line, durably. */
export function appendLine(file: string, line: string): void {
  ensurePrivateDir(path.dirname(file));
  const fd = fs.openSync(file, "a", 0o600);
  try {
    fs.writeSync(fd, line.endsWith("\n") ? line : line + "\n");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
