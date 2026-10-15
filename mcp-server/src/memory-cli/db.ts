/**
 * The one way this CLI opens a database connection.
 *
 * Tight timeouts are the point. A hook sits on the path that opens a session or
 * submits a prompt, so a dead database must cost a second, not a minute. TCP
 * keepalive makes a connection that dies mid-statement fail fast instead of
 * hanging on a socket nobody answers.
 *
 * One connect retry is allowed (CLI only, never hooks): nothing has been sent
 * yet, so a retry cannot duplicate a write. A drop during a statement is not
 * retried here; the outbox owns that case.
 */
import pg from "pg";

export interface DbOptions {
  url: string;
  connectTimeoutMs: number;
  statementTimeoutMs: number;
  retryConnect?: boolean;
  retryDelayMs?: number;
}

export type Queryable = Pick<pg.Client, "query">;

export interface DbHandle extends Queryable {
  close(): Promise<void>;
}

async function connectOnce(opts: DbOptions): Promise<pg.Client> {
  const client = new pg.Client({
    connectionString: opts.url,
    connectionTimeoutMillis: opts.connectTimeoutMs,
    statement_timeout: opts.statementTimeoutMs,
    query_timeout: opts.statementTimeoutMs + 1000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
    application_name: "mycobrain-memory",
  });
  // An idle client whose server goes away emits 'error'; without a listener
  // that would crash the process, which a hook must never do.
  client.on("error", () => undefined);
  try {
    await client.connect();
    return client;
  } catch (err) {
    await client.end().catch(() => undefined);
    throw err;
  }
}

export async function openDb(opts: DbOptions): Promise<DbHandle> {
  let client: pg.Client;
  try {
    client = await connectOnce(opts);
  } catch (err) {
    if (!opts.retryConnect) throw err;
    await new Promise((r) => setTimeout(r, opts.retryDelayMs ?? 2000));
    client = await connectOnce(opts);
  }
  return {
    query: client.query.bind(client) as pg.Client["query"],
    close: async () => {
      await client.end().catch(() => undefined);
    },
  };
}

/**
 * True when the failure is about reaching the store rather than the store's
 * verdict. Those are safe to retry with the frozen request: the idempotency key
 * makes a write that did commit come back created=false.
 *
 * SQLSTATE class 08 is connection exceptions; 57P01-57P03 are shutdowns;
 * 57014 is a statement timeout (treated as transport, as psycopg2 does).
 * An error with no SQLSTATE at all never reached the server's parser.
 */
export function isTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return true;
  const code = (err as { code?: unknown }).code;
  if (typeof code !== "string") return true;
  if (/^[0-9A-Z]{5}$/.test(code)) {
    return code.startsWith("08") || code === "57014" || code.startsWith("57P");
  }
  // Node socket errors: ECONNREFUSED, ETIMEDOUT, ENOTFOUND, ECONNRESET...
  return true;
}

/** First line of an error, with anything that looks like a password removed. */
export function redactError(err: unknown): string {
  const name = err instanceof Error ? err.constructor.name : "Error";
  const message = err instanceof Error ? err.message : String(err);
  const first = (message.trim().split("\n")[0] ?? "")
    .replace(/(password|pwd)\s*=\s*\S+/gi, "$1=***")
    .replace(/:\/\/([^:@/\s]+):[^@\s]*@/g, "://$1:***@");
  return first ? `${name}: ${first}` : name;
}
