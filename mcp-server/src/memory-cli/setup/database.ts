/**
 * Where memory lives: a local Postgres with pgvector (the default) or any
 * Postgres connection string (Supabase, Neon, RDS, self-hosted).
 *
 * Local, in order:
 *   1. A local server this setup used before (its admin URL file is still there).
 *   2. A running server on 127.0.0.1 (Homebrew postgresql@16/17, Postgres.app,
 *      or a container) that lets this user, or `postgres`, in as a superuser
 *      without a password, and offers pgvector.
 *   3. A Docker container `pgvector/pgvector:pg17` with a named volume on a free
 *      port, its superuser password generated here and kept in a 0600 file.
 *   4. Otherwise the exact commands to install Postgres and pgvector, and a
 *      clean stop.
 *
 * Every probe is injected, so tests never touch a real Docker daemon or a
 * real server they did not name. Ports are probed by connecting only to the
 * ones listed; a free port for a new container is found by binding, never by
 * connecting.
 */
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { redactUrl, type Env } from "../config.js";
import { resolveUrlRef } from "../admin.js";
import { secret, writeSecretFile } from "../init.js";

export const CONTAINER = "mycobrain-memory-pg";
export const VOLUME = "mycobrain-memory-pgdata";
export const IMAGE = "pgvector/pgvector:pg17";
export const DEFAULT_DATABASE = "mycobrain_memory";
export const LOCAL_PORTS = [5432, 5433];
/** Ports a probe never connects to, whatever it is asked. */
export const NEVER_PROBE = new Set([54331]);
const CONTAINER_PORTS = Array.from({ length: 40 }, (_, i) => 55400 + i);

export interface PgProbe {
  reachable: boolean;
  authFailed?: boolean;
  superuser?: boolean;
  pgvector?: boolean;
  pgcrypto?: boolean;
  version?: string;
  error?: string;
}

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface DbDeps {
  which(cmd: string): string | null;
  run(cmd: string, args: string[]): CommandResult;
  probePostgres(url: string): Promise<PgProbe>;
  portFree(port: number): Promise<boolean>;
  sleep(ms: number): Promise<void>;
  /** The OS login name, for the Homebrew / Postgres.app default role. */
  osUser(): string;
}

export interface DbChoice {
  /** env:NAME or file:/path for the connection init uses. */
  databaseUrlRef: string;
  superuserUrlRef?: string;
  kind: "local-existing" | "local-docker" | "cloud";
  summary: string;
  local?: { kind: "docker"; container: string; volume: string; port: number; image: string } | { kind: "existing"; port: number; user: string };
  /** Extra environment for init (a dry run passes the URL this way instead of writing a file). */
  env?: Record<string, string>;
  /** Dry run with no database to talk to yet: init is described, not run. */
  skipInit?: boolean;
}

export class DbStop extends Error {
  constructor(message: string, readonly lines: string[] = []) {
    super(message);
  }
}

export function localUrl(user: string, port: number, db: string, password?: string): string {
  const u = new URL("postgresql://127.0.0.1");
  u.username = encodeURIComponent(user);
  if (password) u.password = encodeURIComponent(password);
  u.port = String(port);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

export function adminUrlFile(configDirectory: string): string {
  return path.join(configDirectory, "credentials", "memory-admin.url");
}

/** Where a hosted connection given as env:NAME is kept, so later shells need not export it. */
export function cloudUrlFile(configDirectory: string, which: "admin" | "superuser"): string {
  return path.join(configDirectory, "credentials", which === "admin" ? "database-admin.url" : "database-superuser.url");
}

/**
 * An env: reference only exists in the shell that ran setup, but the config
 * keeps the admin reference for `house add`, `entity add` and `binding add`,
 * which a later shell runs. Copy the value into a 0600 file (after saying so)
 * and use a file: reference instead. A file: reference is kept as it is.
 */
async function persistEnvRef(ref: string | undefined, file: string, opts: {
  env: Env; dryRun: boolean; say: (l: string) => void; confirm: (q: string, d: boolean) => Promise<boolean>;
}): Promise<string | undefined> {
  if (!ref || !ref.startsWith("env:")) return ref;
  const name = ref.slice(4);
  if (opts.dryRun) {
    opts.say(`(dry run) would copy $${name} into ${file} (0600) so admin commands work in a new terminal`);
    return ref;
  }
  if (!(await opts.confirm(`Save the connection string from $${name} to ${file} (mode 0600), so admin commands work in a new terminal?`, true))) {
    opts.say(`Kept env:${name}. Export ${name} in every shell where you run \`house add\`, \`entity add\` or \`binding add\`.`);
    return ref;
  }
  writeSecretFile(file, resolveUrlRef(ref, opts.env, "--database-url-ref"));
  opts.say(`Saved $${name} to ${file} (0600); the config refers to that file, so ${name} need not stay exported.`);
  return `file:${file}`;
}

export function dockerEnvFile(configDirectory: string): string {
  return path.join(configDirectory, "credentials", "local-postgres.env");
}

/** The real probe: connect, ask who we are and what the server offers. Never throws. */
export async function realProbePostgres(url: string): Promise<PgProbe> {
  const port = Number(new URL(url).port || 5432);
  if (NEVER_PROBE.has(port)) return { reachable: false, error: `port ${port} is excluded` };
  const pg = (await import("pg")).default;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 2500, statement_timeout: 5000 });
  client.on("error", () => undefined);
  try {
    await client.connect();
    const r = await client.query(`
      select (select rolsuper from pg_roles where rolname = current_user) as su,
             exists (select 1 from pg_available_extensions where name = 'vector') as vec,
             exists (select 1 from pg_available_extensions where name = 'pgcrypto') as cry,
             current_setting('server_version') as v`);
    const row = r.rows[0];
    return { reachable: true, superuser: row.su, pgvector: row.vec, pgcrypto: row.cry, version: row.v };
  } catch (err) {
    const code = (err as { code?: string }).code;
    const authFailed = code === "28P01" || code === "28000" || /password authentication|no password supplied|role .* does not exist/i.test((err as Error).message);
    const reachable = Boolean(code && /^[0-9A-Z]{5}$/.test(code));
    return { reachable: reachable || authFailed, authFailed, error: (err as Error).message.split("\n")[0] };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Free when we can bind it on loopback. Binding, not connecting: nothing is contacted. */
export function realPortFree(port: number): Promise<boolean> {
  if (NEVER_PROBE.has(port)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ host: "127.0.0.1", port, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export function defaultOsUser(): string {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER ?? "postgres";
  }
}

export interface LocalScan {
  found: { url: string; port: number; user: string; probe: PgProbe } | null;
  notes: string[];
}

/** Look for a running local server we can use as a superuser. */
export async function scanLocal(deps: DbDeps, ports: number[]): Promise<LocalScan> {
  const notes: string[] = [];
  const users = [...new Set([deps.osUser(), "postgres"].filter(Boolean))];
  for (const port of ports) {
    if (NEVER_PROBE.has(port)) continue;
    let seen = false;
    for (const user of users) {
      const url = localUrl(user, port, "postgres");
      const probe = await deps.probePostgres(url);
      if (!probe.reachable) continue;
      seen = true;
      if (probe.authFailed) continue;
      if (!probe.superuser) {
        notes.push(`127.0.0.1:${port} lets ${user} in, but not as a superuser.`);
        continue;
      }
      if (!probe.pgvector || !probe.pgcrypto) {
        notes.push(`Postgres ${probe.version ?? ""} on 127.0.0.1:${port} has no ${!probe.pgvector ? "pgvector" : "pgcrypto"}.`.replace("  ", " "));
        return { found: { url, port, user, probe }, notes };
      }
      return { found: { url, port, user, probe }, notes };
    }
    if (seen) notes.push(`127.0.0.1:${port} answers but asks for a password (or knows neither ${users.join(" nor ")}).`);
  }
  return { found: null, notes };
}

export function installHelp(platform: NodeJS.Platform): string[] {
  const lines = ["Install Postgres with pgvector, then run setup again:"];
  if (platform === "darwin") {
    lines.push(
      "  brew install postgresql@17 pgvector",
      "  brew services start postgresql@17",
      "Or Postgres.app (https://postgresapp.com), which ships pgvector.",
    );
  } else {
    lines.push(
      "  sudo apt install -y postgresql-common",
      "  sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh",
      "  sudo apt install -y postgresql-17 postgresql-17-pgvector",
      "  sudo -u postgres createuser --superuser \"$USER\"",
      "(Fedora/RHEL: sudo dnf install postgresql-server pgvector.)",
    );
  }
  lines.push(
    "Or install Docker and let setup run pgvector/pgvector:pg17 for you.",
    "Or use a hosted Postgres: mycobrain-setup memory --database url --database-url-ref env:MYCOBRAIN_DATABASE_URL",
  );
  return lines;
}

export function pgvectorHelp(platform: NodeJS.Platform, version?: string): string[] {
  const major = version ? version.split(".")[0] : "17";
  return platform === "darwin"
    ? ["Add pgvector to that server:", "  brew install pgvector        # Homebrew postgresql@14/@17", "Postgres.app 15+ already includes it; update the app if yours does not."]
    : ["Add pgvector to that server:", `  sudo apt install -y postgresql-${major}-pgvector`];
}

export function dockerAvailable(deps: DbDeps): { cli: boolean; daemon: boolean } {
  if (!deps.which("docker")) return { cli: false, daemon: false };
  const r = deps.run("docker", ["info", "--format", "{{.ServerVersion}}"]);
  return { cli: true, daemon: r.status === 0 };
}

/** State of our container: absent, or its run state and host port. */
export function containerState(deps: DbDeps): { exists: boolean; running: boolean; port: number | null } {
  const r = deps.run("docker", ["ps", "-a", "--filter", `name=^/${CONTAINER}$`, "--format", "{{.State}}"]);
  const state = r.stdout.trim();
  if (r.status !== 0 || !state) return { exists: false, running: false, port: null };
  const p = deps.run("docker", ["port", CONTAINER, "5432/tcp"]);
  const m = /:(\d+)\s*$/m.exec(p.stdout.trim());
  return { exists: true, running: state === "running", port: m ? Number(m[1]) : null };
}

export async function freePort(deps: DbDeps, preferred?: number): Promise<number> {
  const candidates = preferred ? [preferred, ...CONTAINER_PORTS] : CONTAINER_PORTS;
  for (const port of candidates) {
    if (NEVER_PROBE.has(port)) continue;
    if (await deps.portFree(port)) return port;
  }
  throw new DbStop("no free port found for the Postgres container (tried 55400-55439); pass --local-port");
}

export async function waitReady(deps: DbDeps, url: string, tries = 60): Promise<PgProbe> {
  let last: PgProbe = { reachable: false };
  for (let i = 0; i < tries; i++) {
    last = await deps.probePostgres(url);
    if (last.reachable && !last.authFailed && last.superuser) return last;
    await deps.sleep(1000);
  }
  throw new DbStop(`the Postgres container did not accept connections in ${tries} seconds (${last.error ?? "no answer"}). See: docker logs ${CONTAINER}`);
}

/** Read the password a previous run generated for the container. */
export function readDockerPassword(file: string, read: (f: string) => string | null): string | null {
  const text = read(file);
  const m = text ? /^POSTGRES_PASSWORD=(.+)$/m.exec(text) : null;
  return m ? m[1].trim() : null;
}

export interface CloudInfo {
  host: string;
  port: number;
  user: string;
  database: string;
  supabase: boolean;
  pooler: boolean;
  lines: string[];
}

/** What a hosted connection string is, and what to tell the user about it. Never prints the password. */
export function describeCloud(ref: string, env: Env): CloudInfo {
  const url = resolveUrlRef(ref, env, "--database-url-ref");
  const u = new URL(url);
  const host = u.hostname;
  const port = Number(u.port || 5432);
  const user = decodeURIComponent(u.username);
  const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
  const supabase = /supabase\.(co|com)$/i.test(host);
  const pooler = /pooler/i.test(host);
  const lines = [`Database: ${redactUrl(url)}`];
  if (supabase) {
    lines.push(
      "Supabase:",
      "  - Use the direct connection (db.<project>.supabase.co:5432) or the session pooler",
      "    (<region>.pooler.supabase.com:5432, user postgres.<project-ref>). Not the transaction pooler on 6543.",
      "  - Enable pgvector and pgcrypto in Database > Extensions, schema `extensions` (setup tries this itself).",
      "  - The postgres role bypasses row-level security and owns the memory schema; setup creates a separate",
      "    gateway login for agents. Pooled logins keep the .<project-ref> suffix, which setup adds for you.",
      "  - TLS: add ?sslmode=no-verify to the URL, or sslmode=verify-full with sslrootcert=<Supabase CA file>.",
    );
  }
  if (port === 6543) {
    throw new DbStop("port 6543 is a transaction pooler: it drops session state between statements, which setup needs. "
      + "Use the direct connection or the session pooler on port 5432.", lines);
  }
  return { host, port, user, database, supabase, pooler, lines };
}

/**
 * Choose the database. `confirm` asks before starting a container. Returns
 * null when the user declines; throws DbStop with instructions when there is
 * nothing to use.
 */
export async function chooseDatabase(
  deps: DbDeps,
  opts: {
    mode: "local" | "url";
    databaseUrlRef?: string;
    superuserUrlRef?: string;
    databaseName: string;
    localPort?: number;
    configDir: string;
    platform: NodeJS.Platform;
    env: Env;
    dryRun: boolean;
    read: (f: string) => string | null;
    say: (line: string) => void;
    confirm: (q: string, def: boolean) => Promise<boolean>;
  },
): Promise<DbChoice | null> {
  if (opts.mode === "url") {
    if (!opts.databaseUrlRef) throw new DbStop("--database url needs --database-url-ref env:NAME or file:/path (the connection string itself is never a flag)");
    const info = describeCloud(opts.databaseUrlRef, opts.env);
    for (const l of info.lines) opts.say(l);
    const databaseUrlRef = await persistEnvRef(opts.databaseUrlRef, cloudUrlFile(opts.configDir, "admin"), opts) as string;
    const superuserUrlRef = opts.superuserUrlRef === opts.databaseUrlRef
      ? databaseUrlRef
      : await persistEnvRef(opts.superuserUrlRef, cloudUrlFile(opts.configDir, "superuser"), opts);
    return {
      kind: "cloud", databaseUrlRef, superuserUrlRef,
      summary: `${info.supabase ? "Supabase" : "hosted Postgres"} at ${info.host}:${info.port}/${info.database}`,
    };
  }

  const adminFile = adminUrlFile(opts.configDir);
  // 1. What a previous run set up.
  const previous = opts.read(adminFile)?.trim();
  if (previous) {
    const probe = await deps.probePostgres(previous);
    if (probe.reachable && !probe.authFailed && probe.superuser) {
      opts.say(`Using the local Postgres from the last setup (${redactUrl(previous)}).`);
      const port = Number(new URL(previous).port || 5432);
      return { kind: "local-existing", databaseUrlRef: `file:${adminFile}`, superuserUrlRef: `file:${adminFile}`, summary: `local Postgres on 127.0.0.1:${port}` };
    }
  }

  // 2. A running local server.
  const scan = await scanLocal(deps, opts.localPort ? [opts.localPort] : LOCAL_PORTS);
  for (const n of scan.notes) opts.say(n);
  if (scan.found && scan.found.probe.pgvector && scan.found.probe.pgcrypto) {
    const { port, user, probe } = scan.found;
    const url = localUrl(user, port, opts.databaseName);
    opts.say(`Found Postgres ${probe.version ?? ""} on 127.0.0.1:${port} (superuser ${user}, pgvector available).`.replace("  ", " "));
    if (!opts.dryRun) writeSecretFile(adminFile, url);
    return {
      kind: "local-existing", databaseUrlRef: opts.dryRun ? "env:MYCOBRAIN_SETUP_DRY_RUN" : `file:${adminFile}`,
      superuserUrlRef: opts.dryRun ? "env:MYCOBRAIN_SETUP_DRY_RUN" : `file:${adminFile}`,
      summary: `local Postgres on 127.0.0.1:${port}, database ${opts.databaseName}`,
      local: { kind: "existing", port, user },
      env: opts.dryRun ? { MYCOBRAIN_SETUP_DRY_RUN: url } : undefined,
    };
  }
  const missingVector = scan.found && !(scan.found.probe.pgvector && scan.found.probe.pgcrypto);

  // 3. Docker.
  const docker = dockerAvailable(deps);
  if (docker.cli && !docker.daemon) opts.say("Docker is installed but its daemon is not running (start Docker Desktop, or `sudo systemctl start docker`).");
  if (docker.daemon) {
    const envFile = dockerEnvFile(opts.configDir);
    const state = containerState(deps);
    const password = readDockerPassword(envFile, opts.read);
    if (state.exists && !password) {
      throw new DbStop(`a container named ${CONTAINER} exists but its password file ${envFile} is gone. `
        + `Remove it (docker rm -f ${CONTAINER}; docker volume rm ${VOLUME} deletes its data) or point setup at it with --database url.`);
    }
    const port = state.port ?? await freePort(deps, opts.localPort);
    const ask = state.exists
      ? `${state.running ? "Use" : "Start"} the ${CONTAINER} container on 127.0.0.1:${port}?`
      : `${missingVector ? "That server lacks pgvector. " : "No local Postgres with pgvector found. "}Start ${IMAGE} in Docker as ${CONTAINER} (volume ${VOLUME}, 127.0.0.1:${port})?`;
    if (!(await opts.confirm(ask, true))) return null;
    if (opts.dryRun) {
      opts.say(`(dry run) would ${state.exists ? "start" : "create"} container ${CONTAINER} on 127.0.0.1:${port}`);
      return {
        kind: "local-docker", databaseUrlRef: "env:MYCOBRAIN_SETUP_DRY_RUN", superuserUrlRef: "env:MYCOBRAIN_SETUP_DRY_RUN",
        summary: `Docker ${IMAGE} on 127.0.0.1:${port} (not started: dry run)`,
        local: { kind: "docker", container: CONTAINER, volume: VOLUME, port, image: IMAGE },
        skipInit: true,
      };
    }
    let pw = password;
    if (!state.exists) {
      pw = pw ?? secret(24);
      writeSecretFile(envFile, `POSTGRES_PASSWORD=${pw}`);
      const r = deps.run("docker", ["run", "-d", "--name", CONTAINER, "--restart", "unless-stopped",
        "-p", `127.0.0.1:${port}:5432`, "-v", `${VOLUME}:/var/lib/postgresql/data`, "--env-file", envFile, IMAGE]);
      if (r.status !== 0) throw new DbStop(`docker run failed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`);
      opts.say(`Started ${CONTAINER} (${IMAGE}) on 127.0.0.1:${port}; superuser password in ${envFile} (0600).`);
    } else if (!state.running) {
      const r = deps.run("docker", ["start", CONTAINER]);
      if (r.status !== 0) throw new DbStop(`docker start ${CONTAINER} failed: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? ""}`);
      opts.say(`Started the existing ${CONTAINER} container on 127.0.0.1:${port}.`);
    }
    const adminUrl = localUrl("postgres", port, opts.databaseName, pw as string);
    await waitReady(deps, localUrl("postgres", port, "postgres", pw as string));
    writeSecretFile(adminFile, adminUrl);
    return {
      kind: "local-docker", databaseUrlRef: `file:${adminFile}`, superuserUrlRef: `file:${adminFile}`,
      summary: `Docker ${IMAGE} on 127.0.0.1:${port}, database ${opts.databaseName}`,
      local: { kind: "docker", container: CONTAINER, volume: VOLUME, port, image: IMAGE },
    };
  }

  // 4. Nothing to use.
  if (missingVector && scan.found) {
    throw new DbStop(`Postgres on 127.0.0.1:${scan.found.port} has no pgvector, and Docker is not available.`,
      pgvectorHelp(opts.platform, scan.found.probe.version));
  }
  throw new DbStop("No local Postgres with pgvector found, and Docker is not available.", installHelp(opts.platform));
}
