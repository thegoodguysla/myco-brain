/**
 * Connection to the portable memory store behind brain_memory_context and
 * brain_memory_write.
 *
 * The store is the `memory` schema from memory-schema/0001-0011 (shipped in this package). It
 * can live in its own database or in the same database as the engine:
 *
 *   MEMORY_DATABASE_URL         a separate memory database. Use a login that
 *                               is a non-superuser, non-bypass member of
 *                               memory_gateway.
 *   (unset)                     the engine's DATABASE_URL (or SUPABASE_DB_URL)
 *                               is used, but only after the server has checked
 *                               that the memory schema is installed there.
 *   MEMORY_GATEWAY_CREDENTIAL   this runtime's binding credential (plaintext;
 *                               the database holds only its bcrypt hash).
 *   MEMORY_GATEWAY_AUDIENCE     the audience the credential was issued for.
 *   MEMORY_DATABASE_URL_FILE,   a file holding the value instead (mode 0600),
 *   MEMORY_GATEWAY_CREDENTIAL_FILE  so a client config can name a path rather
 *                               than carry the secret. The plain variable wins.
 *   MEMORY_DATABASE_SSL         "false" to disable TLS, "true" to force it.
 *                               In the same-database case DATABASE_SSL applies
 *                               when this is unset.
 *
 * All of this comes from the server process environment, never from tool
 * input. The gateway functions verify the credential themselves and take scope
 * from that binding's grants; the server sets no session settings and never
 * reads memory tables directly.
 */
import fs from "node:fs";
import pg from "pg";

export type PortableMemoryStoreMode = "separate-database" | "engine-database";

export interface PortableMemoryConfig {
  connectionString: string;
  credential: string;
  audience: string;
  ssl: false | { rejectUnauthorized: false } | undefined;
  mode: PortableMemoryStoreMode;
}

export interface PortableMemoryQueryClient {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export class PortableMemoryConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PortableMemoryConfigError";
  }
}

export const MEMORY_NOT_CONFIGURED_MESSAGE =
  "Memory store not configured. Set MEMORY_GATEWAY_CREDENTIAL and MEMORY_GATEWAY_AUDIENCE " +
  "to the agent binding issued by memory.provision_binding, and MEMORY_DATABASE_URL to the memory database. " +
  "If the memory schema is installed in the engine database, MEMORY_DATABASE_URL can be left unset and DATABASE_URL is used.";

function sslFrom(value: string | undefined): PortableMemoryConfig["ssl"] | null {
  if (value === "false") return false;
  if (value === "true") return { rejectUnauthorized: false };
  return null;
}

/**
 * Returns null when no memory store is configured at all, a config when one
 * is, and throws when it is half-configured so a misdeployment fails loudly.
 *
 * A config in "engine-database" mode is only a candidate: call
 * ensurePortableMemorySchema (withPortableMemory does) before trusting it.
 */
/** `NAME`, or the contents of the file `NAME_FILE` names. A missing file reads as unset. */
export function envOrFile(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const file = env[`${name}_FILE`]?.trim();
  if (!file) return undefined;
  try {
    return fs.readFileSync(file, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

export function readPortableMemoryConfig(env: NodeJS.ProcessEnv = process.env): PortableMemoryConfig | null {
  const memoryUrl = envOrFile(env, "MEMORY_DATABASE_URL");
  const credential = envOrFile(env, "MEMORY_GATEWAY_CREDENTIAL") ?? "";
  const audience = env.MEMORY_GATEWAY_AUDIENCE?.trim() ?? "";
  if (!memoryUrl && !credential && !audience) return null;

  const engineUrl = (env.DATABASE_URL || env.SUPABASE_DB_URL || "").trim();
  const connectionString = memoryUrl || engineUrl;
  const mode: PortableMemoryStoreMode = memoryUrl ? "separate-database" : "engine-database";
  const label = memoryUrl ? "MEMORY_DATABASE_URL is set but" : "The memory store is half-configured:";

  if (credential.length < 32 || credential.length > 1024) {
    throw new PortableMemoryConfigError(
      `${label} MEMORY_GATEWAY_CREDENTIAL is missing or shorter than 32 characters`,
    );
  }
  if (!/^[a-z][a-z0-9_.:-]{1,127}$/.test(audience)) {
    throw new PortableMemoryConfigError(
      `${label} MEMORY_GATEWAY_AUDIENCE is missing or malformed`,
    );
  }
  if (!connectionString) {
    throw new PortableMemoryConfigError(
      "MEMORY_GATEWAY_CREDENTIAL is set but neither MEMORY_DATABASE_URL nor DATABASE_URL names a database",
    );
  }

  const ssl = sslFrom(env.MEMORY_DATABASE_SSL) ?? (memoryUrl ? undefined : sslFrom(env.DATABASE_SSL) ?? undefined);
  return { connectionString, credential, audience, ssl, mode };
}

let pool: pg.Pool | null = null;
let poolKey: string | null = null;
const verifiedSchemas = new Set<string>();

function keyFor(config: PortableMemoryConfig): string {
  return `${config.connectionString}|${String(config.ssl === false ? "off" : config.ssl ? "on" : "auto")}`;
}

function getPool(config: PortableMemoryConfig): pg.Pool {
  const key = keyFor(config);
  if (pool && poolKey === key) return pool;
  if (pool) void pool.end().catch(() => undefined);
  pool = new pg.Pool({
    connectionString: config.connectionString,
    ssl: config.ssl,
    max: 4,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
  });
  pool.on("error", (err) => {
    console.error("[portable-memory-db] Unexpected pool error:", err.message);
  });
  poolKey = key;
  return pool;
}

/** The gateway functions the tools call. All must exist for the store to count as installed. */
export const MEMORY_SCHEMA_PROBE_SQL = `
  select count(distinct proc.proname)::int as found
    from pg_catalog.pg_proc proc
    join pg_catalog.pg_namespace ns on ns.oid = proc.pronamespace
   where ns.nspname = 'memory'
     and proc.proname in ('read_authenticated_context', 'record_authenticated_memory', 'owner_principal')`;

const PROBE_EXPECTED = 3;

/**
 * In engine-database mode, confirm the memory schema exists before any gateway
 * call, so an engine-only install gets a configuration error instead of an
 * "undefined function" error. A positive result is cached per database.
 */
export async function ensurePortableMemorySchema(
  config: PortableMemoryConfig,
  client: PortableMemoryQueryClient,
): Promise<void> {
  if (config.mode !== "engine-database") return;
  const key = keyFor(config);
  if (verifiedSchemas.has(key)) return;
  const result = await client.query(MEMORY_SCHEMA_PROBE_SQL);
  if (Number(result.rows[0]?.found ?? 0) !== PROBE_EXPECTED) {
    throw new PortableMemoryConfigError(
      "Memory store not configured. MEMORY_DATABASE_URL is not set and the engine database (DATABASE_URL) " +
        "has no portable memory schema. Run `mycobrain-memory init` against it (or apply memory-schema 0001-0011 and bootstrap it), " +
        "or set MEMORY_DATABASE_URL to a separate memory database.",
    );
  }
  verifiedSchemas.add(key);
}

/** The instance owner as the store records it (memory.instance_settings). */
export async function readOwnerPrincipal(client: PortableMemoryQueryClient): Promise<string | null> {
  const result = await client.query("select memory.owner_principal() as principal_id");
  const value = result.rows[0]?.principal_id;
  return value == null ? null : String(value);
}

/**
 * Run one gateway call inside its own transaction. The read and write
 * functions verify the credential themselves, so no session settings are set.
 */
export async function withPortableMemory<T>(
  config: PortableMemoryConfig,
  fn: (client: PortableMemoryQueryClient) => Promise<T>,
): Promise<T> {
  const client = await getPool(config).connect();
  try {
    await ensurePortableMemorySchema(config, client);
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function closePortableMemoryPool(): Promise<void> {
  verifiedSchemas.clear();
  if (pool) {
    const closing = pool;
    pool = null;
    poolKey = null;
    await closing.end();
  }
}
