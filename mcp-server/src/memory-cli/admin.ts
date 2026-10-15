/**
 * The owner's side of the store: what only the schema owner (or an admin
 * connection acting as it) may do. Houses and entities are created here, not
 * through the gateway, because an agent must never be able to widen its own
 * scope by inventing a house or an organization.
 *
 *   mycobrain-memory house add <slug> "<Display Name>"
 *   mycobrain-memory house list
 *   mycobrain-memory entity add "<Name>" --kind client --house <slug>
 *
 * The connection comes from `--admin-url-ref` or the config's
 * `adminDatabaseUrlRef` (written by `init`), plus `ownerRole` when the schema
 * owner is a role the admin login switches to. Never the gateway login.
 */
import { parseArgs, UsageError } from "./args.js";
import { loadConfig, redactUrl, resolveCredentialRef, type Env, type MemoryConfig } from "./config.js";
import { EXIT, type Io } from "./context.js";
import { openDb, type DbHandle, type Queryable } from "./db.js";
import { columns } from "./render.js";

export const HOUSE_SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
export const ENTITY_KIND = /^[a-z][a-z0-9_-]{1,62}$/;

/**
 * The hint stored beside a credential's hash. The schema requires
 * ^[a-z0-9_-]{4,32}$, so a short name is padded and a long one cut.
 */
export function credentialHint(name: string): string {
  const h = name.toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 32);
  return h.length >= 4 ? h : `${h}-key`.slice(0, 32);
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function resolveUrlRef(ref: string, env: Env, what: string): string {
  if (!/^(env|file):./.test(ref)) throw new UsageError(`${what} must be env:NAME or file:/path; a connection string is never passed on the command line`);
  const url = resolveCredentialRef(ref, env);
  if (!url) throw new UsageError(`${what} ${ref} is empty or missing`);
  return url;
}

export function databaseName(url: string): string {
  const u = new URL(url);
  const name = decodeURIComponent(u.pathname.replace(/^\//, ""));
  return name || decodeURIComponent(u.username) || "postgres";
}

export function withDatabase(url: string, db: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

export function withLogin(url: string, user: string, password: string): string {
  const u = new URL(url);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  return u.toString();
}

/**
 * The user name a new login connects with through the same endpoint as `url`.
 * Connection poolers that route by user name (Supabase's Supavisor:
 * `postgres.<project-ref>` on `*.pooler.supabase.com`) need the same suffix on
 * every login; a direct connection takes the role name as it is.
 */
export function loginName(url: string, role: string): string {
  try {
    const u = new URL(url);
    const user = decodeURIComponent(u.username);
    const dot = user.indexOf(".");
    if (dot > 0 && /pooler/i.test(u.hostname)) return `${role}${user.slice(dot)}`;
  } catch {
    // not a URL: no suffix
  }
  return role;
}

/** Open the owner connection: the admin login, switched to the owner role when there is one. */
export async function openAdmin(url: string, ownerRole?: string | null, statementTimeoutMs = 60_000): Promise<DbHandle> {
  const db = await openDb({ url, connectTimeoutMs: 10_000, statementTimeoutMs, retryConnect: false });
  if (ownerRole) {
    try {
      await db.query(`set role ${quoteIdent(ownerRole)}`);
    } catch (err) {
      await db.close();
      throw err;
    }
  }
  return db;
}

export interface InstanceInfo {
  tenantSlug: string;
  tenantName: string;
  owner: string;
  ownerName: string;
}

/** The bootstrapped instance, or null when the store has no settings row yet. */
export async function instanceInfo(db: Queryable): Promise<InstanceInfo | null> {
  const has = await db.query("select to_regclass('memory.instance_settings') is not null as present");
  if (!has.rows[0]?.present) return null;
  const res = await db.query(`
    select tenant.slug, tenant.display_name as tenant_name, settings.owner_principal_id as owner, principal.display_name as owner_name
      from memory.instance_settings settings
      join memory.tenants tenant on tenant.tenant_id = settings.tenant_id
      join memory.principals principal
        on principal.tenant_id = settings.tenant_id and principal.principal_id = settings.owner_principal_id
     where settings.singleton`);
  const row = res.rows[0];
  if (!row) return null;
  return { tenantSlug: row.slug, tenantName: row.tenant_name, owner: row.owner, ownerName: row.owner_name };
}

export interface HouseSpec {
  slug: string;
  display_name: string;
}

/** `slug` or `slug=Display Name`. */
export function parseHouse(spec: string): HouseSpec {
  const eq = spec.indexOf("=");
  const slug = (eq === -1 ? spec : spec.slice(0, eq)).trim();
  const name = (eq === -1 ? "" : spec.slice(eq + 1)).trim();
  if (!HOUSE_SLUG.test(slug)) throw new UsageError(`house ${JSON.stringify(slug)} must be a lowercase slug (letters, digits, -), 2 to 63 characters`);
  return { slug, display_name: name || titleFromSlug(slug) };
}

export function titleFromSlug(slug: string): string {
  return slug.split("-").filter(Boolean).map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");
}

/** Lowercase slug from a name: "Verdant Grove Landscape Architecture" -> "verdant-grove-landscape-architecture". */
export function slugify(name: string, max = 63): string {
  const slug = name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, max).replace(/-+$/, "");
  return slug;
}

/** Existing house slugs. */
export async function houseSlugs(db: Queryable): Promise<Set<string>> {
  const res = await db.query("select slug from memory.houses where retired_at is null");
  return new Set(res.rows.map((r) => String(r.slug)));
}

/** Adds houses through bootstrap_instance (idempotent). Returns the slugs that were new. */
export async function addHouses(db: Queryable, info: InstanceInfo, houses: HouseSpec[]): Promise<string[]> {
  const before = await houseSlugs(db);
  await db.query("select memory.bootstrap_instance($1, $2, $3, $4, $5::jsonb)",
    [info.tenantSlug, info.tenantName, info.owner, info.ownerName, JSON.stringify(houses)]);
  return houses.map((h) => h.slug).filter((s) => !before.has(s));
}

/**
 * Creates an entity (if new) and places it in a house (if not already there).
 * Returns what changed.
 */
export async function addEntity(db: Queryable, name: string, kind: string, house: string): Promise<{ created: boolean; placed: boolean }> {
  const houseRow = await db.query("select house_id from memory.houses where slug = $1 and tenant_id = memory.instance_tenant_id()", [house]);
  if (!houseRow.rows[0]) throw new UsageError(`unknown house ${house}; add it first with \`mycobrain-memory house add ${house} "<Name>"\``);
  const inserted = await db.query(
    `insert into memory.entities (tenant_id, canonical_name, entity_kind)
     values (memory.instance_tenant_id(), $1, $2)
     on conflict (tenant_id, canonical_name, entity_kind) do nothing
     returning entity_id`, [name, kind]);
  const placed = await db.query(
    `insert into memory.entity_house_assignments (tenant_id, entity_id, house_id, effective_from, recorded_by)
     select entity.tenant_id, entity.entity_id, $3::uuid, now(), memory.owner_principal()
       from memory.entities entity
      where entity.tenant_id = memory.instance_tenant_id() and entity.canonical_name = $1 and entity.entity_kind = $2
        and not exists (
          select 1 from memory.entity_house_assignments assignment
           where assignment.tenant_id = entity.tenant_id and assignment.entity_id = entity.entity_id
             and assignment.house_id = $3::uuid and assignment.effective_to is null)
     returning assignment_id`, [name, kind, houseRow.rows[0].house_id]);
  return { created: inserted.rows.length > 0, placed: placed.rows.length > 0 };
}

function adminConnection(io: Io, flagRef: string | undefined): { url: string; ownerRole: string | null; cfg: MemoryConfig } {
  const cfg = loadConfig(io.env);
  const ref = flagRef ?? cfg.adminDatabaseUrlRef;
  if (!ref) {
    throw new UsageError("no admin connection: pass --admin-url-ref env:NAME|file:/path, or run `mycobrain-memory init` (it records one)");
  }
  let url = resolveUrlRef(ref, io.env, "--admin-url-ref");
  // init records which database the memory is in; the admin login may name another (a superuser's own).
  if (!flagRef && cfg.adminDatabase) url = withDatabase(url, cfg.adminDatabase);
  return { url, ownerRole: cfg.ownerRole ?? null, cfg };
}

async function withInstance<T>(io: Io, flagRef: string | undefined, ownerRoleFlag: string | undefined,
  fn: (db: DbHandle, info: InstanceInfo) => Promise<T>): Promise<T> {
  const conn = adminConnection(io, flagRef);
  const db = await openAdmin(conn.url, ownerRoleFlag ?? conn.ownerRole);
  try {
    const info = await instanceInfo(db);
    if (!info) throw new UsageError(`the store at ${redactUrl(conn.url)} is not initialized; run \`mycobrain-memory init\` first`);
    return await fn(db, info);
  } finally {
    await db.close();
  }
}

export async function cmdHouse(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: ["admin-url-ref", "owner-role"] });
  const [action, slug, ...nameParts] = a.positionals;
  if (action === "add") {
    if (!slug) throw new UsageError("house add needs: <slug> [\"Display Name\"]");
    const house = parseHouse(nameParts.length ? `${slug}=${nameParts.join(" ")}` : slug);
    return withInstance(io, a.flags["admin-url-ref"], a.flags["owner-role"], async (db, info) => {
      const added = await addHouses(db, info, [house]);
      io.out(added.length ? `added house ${house.slug} (${house.display_name})` : `house ${house.slug} already exists`);
      io.out("The owner's own agents read and write every house. A binding capped to other houses does not see it.");
      return EXIT.OK;
    });
  }
  if (action === "list") {
    return withInstance(io, a.flags["admin-url-ref"], a.flags["owner-role"], async (db) => {
      const res = await db.query("select slug, display_name from memory.houses where retired_at is null order by slug");
      for (const line of columns(res.rows.map((r) => [String(r.slug), String(r.display_name ?? "")]))) io.out(line);
      return EXIT.OK;
    });
  }
  throw new UsageError("house needs: add <slug> [\"Display Name\"] | list   [--admin-url-ref ref]");
}

export async function cmdEntity(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: ["kind", "house", "admin-url-ref", "owner-role"] });
  const [action, ...nameParts] = a.positionals;
  if (action !== "add") throw new UsageError("entity needs: add \"<Name>\" --kind <kind> --house <slug>");
  const name = nameParts.join(" ").trim();
  if (!name) throw new UsageError("entity add needs a name");
  const kind = a.flags.kind;
  if (!kind || !ENTITY_KIND.test(kind)) throw new UsageError("entity add needs --kind (lowercase, e.g. client, project, site)");
  const house = a.flags.house;
  if (!house || !HOUSE_SLUG.test(house)) throw new UsageError("entity add needs --house <slug>");
  return withInstance(io, a.flags["admin-url-ref"], a.flags["owner-role"], async (db) => {
    const r = await addEntity(db, name, kind, house);
    io.out(r.created ? `added entity ${name} (${kind})` : `entity ${name} (${kind}) already exists`);
    io.out(r.placed ? `placed it in house ${house}` : `it is already in house ${house}`);
    return EXIT.OK;
  });
}
