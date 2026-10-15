/**
 * Agent bindings beyond the owner's own: an agent scoped to one client, a
 * contractor's runtime, Dream's proposer and reviewer.
 *
 *   mycobrain-memory binding add <name> --house <slug> [--house ...]
 *        [--read normal|internal] [--write normal|internal|none]
 *        [--capability propose|admin]... [--all-houses] [--print] [--runtime r]
 *   mycobrain-memory binding list
 *   mycobrain-memory binding revoke <name>
 *
 * Like `house add` and `entity add`, these run on the owner connection that
 * `init` recorded (`adminDatabaseUrlRef`, switched to `ownerRole` when the
 * schema owner is a role that cannot log in): provisioning is the owner's act,
 * never an agent's. The rules the schema enforces and that are easy to trip
 * over by hand are applied here:
 *
 *   - The binding name is the agent's principal id and its runtime name, so it
 *     must match ^[a-z][a-z0-9_-]{1,62}$ and must not be the owner's id.
 *   - The stored credential hint must match ^[a-z0-9_-]{4,32}$; it is derived
 *     from the name (padded or cut), never asked for.
 *   - The credential is random, sent to the database only as a bcrypt hash,
 *     and written to a 0600 file. It is never printed.
 *   - The read cap defaults to `normal`, the point of a scoped binding. A
 *     binding capped at `normal` cannot write an `internal` fact, so the
 *     config remembers the cap and `write`/harvest default to it.
 *
 * Re-running `add` only adds what is missing. `revoke` disables the binding,
 * revokes its credentials and grants, and removes the local file and config
 * entry; history it wrote stays.
 */
import fs from "node:fs";
import { credentialHint, HOUSE_SLUG, instanceInfo, openAdmin, resolveUrlRef, withDatabase } from "./admin.js";
import { parseArgs, UsageError } from "./args.js";
import { loadConfig, redactUrl, saveConfig, type BindingConfig, type MemoryConfig } from "./config.js";
import { EXIT, type Io } from "./context.js";
import { redactError, type DbHandle, type Queryable } from "./db.js";
import { hookSnippet } from "./hooks.js";
import { columns } from "./render.js";
import { credentialFile, secret, serviceUrlFile, writeSecretFile } from "./init.js";

export const BINDING_NAME = /^[a-z][a-z0-9_-]{1,62}$/;
const CAPS = ["normal", "internal"] as const;
type Cap = (typeof CAPS)[number];
const EXTRA_ACTIONS = ["propose", "admin"] as const;
type ExtraAction = (typeof EXTRA_ACTIONS)[number];

export interface GrantSpec {
  action: "read" | "write" | ExtraAction;
  /** null: every house. */
  house: string | null;
  cap: Cap;
}

export interface BindingPlan {
  name: string;
  audience: string;
  houses: string[] | null;
  read: Cap;
  write: Cap | "none";
  extra: ExtraAction[];
  grants: GrantSpec[];
}

/** Validate the flags and work out every grant, before touching the database. */
export function planBinding(name: string | undefined, opts: {
  houses: string[]; allHouses: boolean; read?: string; write?: string; capabilities: string[];
}): BindingPlan {
  if (!name) throw new UsageError("binding add needs a name, e.g. `binding add maple-agent --house maple-street-hoa`");
  if (!BINDING_NAME.test(name)) {
    throw new UsageError(`binding name ${JSON.stringify(name)} must be lowercase, start with a letter, and use only letters, digits, - and _ (2 to 63 characters)`);
  }
  if (opts.allHouses && opts.houses.length) throw new UsageError("--all-houses and --house are mutually exclusive");
  if (!opts.allHouses && !opts.houses.length) {
    throw new UsageError("binding add needs --house <slug> (repeatable) for a client-scoped agent, or --all-houses");
  }
  for (const h of opts.houses) if (!HOUSE_SLUG.test(h)) throw new UsageError(`--house ${JSON.stringify(h)} is not a house slug`);
  const read = (opts.read ?? "normal") as Cap;
  if (!CAPS.includes(read)) throw new UsageError("--read must be normal or internal");
  const write = (opts.write ?? read) as Cap | "none";
  if (write !== "none" && !CAPS.includes(write)) throw new UsageError("--write must be normal, internal or none");
  if (write !== "none" && CAPS.indexOf(write) > CAPS.indexOf(read)) {
    throw new UsageError(`--write ${write} with --read ${read} would let the binding write facts it cannot read back; raise --read or lower --write`);
  }
  const extra = [...new Set(opts.capabilities)] as ExtraAction[];
  for (const c of extra) if (!EXTRA_ACTIONS.includes(c)) throw new UsageError("--capability takes propose or admin");
  const houses = opts.allHouses ? null : [...new Set(opts.houses)];
  const scopes: Array<string | null> = houses ?? [null];
  const grants: GrantSpec[] = [];
  for (const h of scopes) {
    grants.push({ action: "read", house: h, cap: read });
    if (write !== "none") grants.push({ action: "write", house: h, cap: write });
    for (const c of extra) grants.push({ action: c, house: h, cap: read });
  }
  return { name, audience: `mcp.${name}`, houses, read, write, extra, grants };
}

function adminUrl(io: Io, flagRef: string | undefined): { url: string; cfg: MemoryConfig } {
  const cfg = loadConfig(io.env);
  const ref = flagRef ?? cfg.adminDatabaseUrlRef;
  if (!ref) throw new UsageError("no admin connection: pass --admin-url-ref env:NAME|file:/path, or run `mycobrain-memory init` (it records one)");
  let url = resolveUrlRef(ref, io.env, "--admin-url-ref");
  if (!flagRef && cfg.adminDatabase) url = withDatabase(url, cfg.adminDatabase);
  return { url, cfg };
}

/** A clearer message for the mistake people make most: connecting as a login that is not the schema owner. */
function ownerHint(err: unknown, ownerRole: string | null): Error {
  const text = redactError(err);
  if (/permission denied|row-level security|policy/i.test(text)) {
    return new UsageError(`${text}. Bindings are provisioned as the schema owner: the admin connection must be the owner, `
      + `or a login that can SET ROLE to it (${ownerRole ? `config ownerRole is ${ownerRole}` : "pass --owner-role <database>_owner"}).`);
  }
  return err instanceof Error ? err : new Error(text);
}

async function withOwner<T>(io: Io, a: { flags: Record<string, string> }, fn: (db: DbHandle, cfg: MemoryConfig) => Promise<T>): Promise<T> {
  const { url, cfg } = adminUrl(io, a.flags["admin-url-ref"]);
  const ownerRole = a.flags["owner-role"] ?? cfg.ownerRole ?? null;
  let db: DbHandle;
  try {
    db = await openAdmin(url, ownerRole);
  } catch (err) {
    throw ownerHint(err, ownerRole);
  }
  try {
    if (!(await instanceInfo(db))) throw new UsageError(`the store at ${redactUrl(url)} is not initialized; run \`mycobrain-memory init\` first`);
    return await fn(db, cfg);
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw ownerHint(err, ownerRole);
  } finally {
    await db.close();
  }
}

async function houseIds(db: Queryable, slugs: string[]): Promise<Map<string, string>> {
  const res = await db.query(
    "select slug, house_id from memory.houses where tenant_id = memory.instance_tenant_id() and retired_at is null and slug = any($1::text[])", [slugs]);
  return new Map(res.rows.map((r) => [String(r.slug), String(r.house_id)]));
}

function readSecret(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

async function credentialWorks(db: Queryable, credential: string | null, audience: string, bindingId: string): Promise<boolean> {
  if (!credential) return false;
  try {
    const r = await db.query("select binding_id from memory.authenticate_credential($1, $2)", [credential, audience]);
    return String(r.rows[0]?.binding_id) === bindingId;
  } catch {
    return false;
  }
}

async function issueCredential(db: Queryable, bindingId: string, name: string, audience: string): Promise<string> {
  const credential = secret(32);
  await db.query(
    "update memory.credential_issuances set status = 'revoked', revoked_at = now() where binding_id = $1 and status = 'active'", [bindingId]);
  await db.query(
    `insert into memory.credential_issuances (tenant_id, binding_id, credential_hash, credential_hint, audience, issued_by)
     values (memory.instance_tenant_id(), $1, extensions.crypt($2, extensions.gen_salt('bf')), $3, $4, memory.owner_principal())`,
    [bindingId, credential, credentialHint(name), audience]);
  return credential;
}

export async function bindingAdd(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, {
    values: ["read", "write", "runtime", "admin-url-ref", "owner-role"],
    multi: ["house", "capability"],
    switches: ["all-houses", "print"],
  });
  const plan = planBinding(a.positionals[0], {
    houses: a.lists.house ?? [], allHouses: a.switches.has("all-houses"),
    read: a.flags.read, write: a.flags.write, capabilities: a.lists.capability ?? [],
  });
  if (a.flags.runtime && !["claude-code", "codex", "cursor", "claude-desktop", "windsurf"].includes(a.flags.runtime)) {
    throw new UsageError("--runtime takes claude-code, codex, cursor, claude-desktop or windsurf");
  }
  const file = credentialFile(io.env, plan.name);
  return withOwner(io, a, async (db, cfg) => {
    const owner = (await db.query("select memory.owner_principal() as owner")).rows[0]?.owner;
    if (plan.name === owner) throw new UsageError(`${plan.name} is the owner's own id; an agent binding needs a name of its own`);
    let ids = new Map<string, string>();
    if (plan.houses) {
      ids = await houseIds(db, plan.houses);
      const missing = plan.houses.filter((h) => !ids.has(h));
      if (missing.length) {
        throw new UsageError(`unknown house ${missing.join(", ")}; add it first with \`mycobrain-memory house add ${missing[0]} "<Name>"\``);
      }
    }
    await db.query("begin");
    try {
      const existing = await db.query(
        "select binding_id, status from memory.agent_bindings where tenant_id = memory.instance_tenant_id() and runtime_name = $1", [plan.name]);
      let bindingId: string;
      let credential: string | null = null;
      if (!existing.rows[0]) {
        credential = secret(32);
        const r = await db.query(
          "select memory.provision_binding($1, $1, $2, extensions.crypt($3, extensions.gen_salt('bf')), $4) as id",
          [plan.name, plan.audience, credential, credentialHint(plan.name)]);
        bindingId = String(r.rows[0].id);
        io.out(`provisioned binding ${plan.name} (audience ${plan.audience})`);
      } else {
        bindingId = String(existing.rows[0].binding_id);
        if (existing.rows[0].status !== "active") {
          await db.query("update memory.agent_bindings set status = 'active', disabled_at = null where binding_id = $1", [bindingId]);
          credential = await issueCredential(db, bindingId, plan.name, plan.audience);
          io.out(`re-activated revoked binding ${plan.name} with a new credential`);
        } else if (await credentialWorks(db, readSecret(file), plan.audience, bindingId)) {
          io.out(`binding ${plan.name} exists and its credential file works`);
        } else {
          credential = await issueCredential(db, bindingId, plan.name, plan.audience);
          io.out(`binding ${plan.name} existed without a working local credential: issued a new one (old ones revoked)`);
        }
      }
      for (const g of plan.grants) {
        const houseId = g.house ? ids.get(g.house) ?? null : null;
        const has = await db.query(
          `select 1 from memory.capability_grants grant_row
            where grant_row.binding_id = $1 and grant_row.action = $2::memory.capability_action
              and grant_row.principal_id = memory.owner_principal()
              and grant_row.house_id is not distinct from $3::uuid and grant_row.entity_id is null
              and grant_row.client_scope is null and grant_row.task_scope is null
              and grant_row.max_sensitivity = $4::memory.sensitivity_kind
              and grant_row.revoked_at is null and (grant_row.expires_at is null or grant_row.expires_at > now())`,
          [bindingId, g.action, houseId, g.cap]);
        if (has.rows.length) continue;
        await db.query(
          "select memory.grant_capability($1, $2::memory.capability_action, memory.owner_principal(), $3::uuid, null, null, null, $4::memory.sensitivity_kind, $5)",
          [bindingId, g.action, houseId, g.cap, `binding add ${plan.name}`]);
        io.out(`granted ${g.action} on ${g.house ?? "every house"}, up to ${g.cap}`);
      }
      await db.query("commit");
      // The file only after the database has the hash: a failed commit leaves no orphan credential.
      if (credential) writeSecretFile(file, credential);
    } catch (err) {
      await db.query("rollback").catch(() => undefined);
      throw err;
    }

    const entry: BindingConfig = {
      audience: plan.audience,
      credentialRef: `file:${file}`,
      ...(plan.write !== "none" ? { sensitivity: plan.write } : {}),
      ...(plan.houses ? { house: plan.houses[0] } : {}),
    };
    const next: MemoryConfig = { ...cfg, bindings: { ...(cfg.bindings ?? {}), [plan.name]: entry } };
    saveConfig(io.env, next);
    io.out(`credential in ${file} (0600); config bindings.${plan.name} points at it`);
    io.out(`reads ${plan.houses ? plan.houses.join(", ") : "every house"} up to ${plan.read}; `
      + (plan.write === "none" ? "cannot write" : `writes up to ${plan.write}${plan.write === "normal" ? " (its writes default to --sensitivity normal)" : ""}`)
      + (plan.extra.length ? `; also ${plan.extra.join(", ")}` : ""));
    for (const line of visibilityLines(plan, await countVisible(db, plan.houses ? [...ids.values()] : null))) io.out(line);
    io.out(`Check it: mycobrain-memory recall --as ${plan.name} -q "..."`);
    if (a.switches.has("print") || a.flags.runtime) printWiring(io, plan.name, a.flags.runtime ?? "claude-code", file);
    return EXIT.OK;
  });
}

export interface Visibility {
  normal: number;
  internal: number;
}

/**
 * Current facts in the granted houses (every house when null), by sensitivity.
 * Counts only: nothing about what the facts say leaves the database.
 */
export async function countVisible(db: Queryable, houseIds: string[] | null): Promise<Visibility> {
  const r = await db.query(
    `select count(*) filter (where sensitivity = 'normal')::int as normal,
            count(*) filter (where sensitivity = 'internal')::int as internal
       from memory.assertions
      where tenant_id = memory.instance_tenant_id() and principal_id = memory.owner_principal()
        and status = 'active' and (effective_to is null or effective_to > now())
        and ($1::uuid[] is null or house_id = any($1::uuid[]))`, [houseIds]);
  return { normal: Number(r.rows[0]?.normal ?? 0), internal: Number(r.rows[0]?.internal ?? 0) };
}

/** What a new binding can see right now, and how to widen it if the owner wants that. */
export function visibilityLines(plan: Pick<BindingPlan, "name" | "houses" | "read">, v: Visibility): string[] {
  const where = plan.houses ? plan.houses.join(", ") : "every house";
  const total = v.normal + v.internal;
  if (plan.read === "internal") return [`It can read all ${total} current fact${total === 1 ? "" : "s"} in ${where}.`];
  const lines = [`It can read ${v.normal} of the ${total} current fact${total === 1 ? "" : "s"} in ${where}; `
    + `${v.internal} ${v.internal === 1 ? "is" : "are"} internal (money and private matters) and stay${v.internal === 1 ? "s" : ""} with the owner.`];
  if (v.internal > 0) {
    const houses = plan.houses ? plan.houses.map((h) => `--house ${h}`).join(" ") : "--all-houses";
    lines.push(`To let it read internal facts too: mycobrain-memory binding add ${plan.name} ${houses} --read internal`);
  }
  return lines;
}

/** The MCP server entry for one binding: file paths only, never the secret. */
export function mcpEntryFor(io: Io, name: string, file: string): Record<string, unknown> {
  return {
    command: "mycobrain-mcp",
    args: [],
    env: {
      MEMORY_DATABASE_URL_FILE: serviceUrlFile(io.env),
      MEMORY_GATEWAY_CREDENTIAL_FILE: file,
      MEMORY_GATEWAY_AUDIENCE: `mcp.${name}`,
    },
  };
}

function printWiring(io: Io, name: string, runtime: string, file: string): void {
  if (runtime === "claude-code" || runtime === "codex") {
    io.out("");
    io.out(`Hooks for ${runtime} as ${name} (merge into ${runtime === "codex" ? "~/.codex/hooks.json" : "the project's .claude/settings.json"}):`);
    io.out(JSON.stringify(hookSnippet(runtime, "mycobrain-memory", name), null, 2));
  }
  io.out("");
  io.out(`MCP server for ${runtime} as ${name} (add under "mcpServers"; no secret in it, only file paths):`);
  io.out(JSON.stringify({ mcpServers: { [`myco-memory-${name}`]: mcpEntryFor(io, name, file) } }, null, 2));
}

interface BindingRow {
  name: string;
  status: string;
  audiences: string[];
  grants: Array<{ action: string; house: string | null; cap: string; entity: string | null }>;
}

export async function listBindings(db: Queryable): Promise<BindingRow[]> {
  const res = await db.query(`
    select binding.runtime_name as name, binding.status::text as status,
           coalesce((select array_agg(distinct issuance.audience order by issuance.audience)
                       from memory.credential_issuances issuance
                      where issuance.binding_id = binding.binding_id and issuance.status = 'active'), '{}') as audiences,
           coalesce((select jsonb_agg(jsonb_build_object('action', grant_row.action, 'house', house.slug,
                                      'cap', grant_row.max_sensitivity, 'entity', entity.canonical_name)
                                      order by grant_row.action, house.slug)
                       from memory.capability_grants grant_row
                       left join memory.houses house on house.house_id = grant_row.house_id
                       left join memory.entities entity on entity.entity_id = grant_row.entity_id
                      where grant_row.binding_id = binding.binding_id and grant_row.revoked_at is null
                        and (grant_row.expires_at is null or grant_row.expires_at > now())), '[]'::jsonb) as grants
      from memory.agent_bindings binding
     where binding.tenant_id = memory.instance_tenant_id()
     order by binding.status, binding.runtime_name`);
  return res.rows.map((r) => ({
    name: String(r.name), status: String(r.status), audiences: (r.audiences as string[]) ?? [],
    grants: (r.grants as BindingRow["grants"]) ?? [],
  }));
}

export function describeGrants(grants: BindingRow["grants"]): string {
  if (!grants.length) return "no grants";
  const byAction = new Map<string, string[]>();
  for (const g of grants) {
    const scope = g.entity ? `entity ${g.entity}` : g.house ?? "every house";
    const list = byAction.get(g.action) ?? [];
    list.push(`${scope} (${g.cap})`);
    byAction.set(g.action, list);
  }
  return [...byAction.entries()].map(([action, scopes]) => `${action}: ${scopes.join(", ")}`).join("; ");
}

export async function bindingList(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: ["admin-url-ref", "owner-role", "format"] });
  return withOwner(io, a, async (db, cfg) => {
    const rows = await listBindings(db);
    if (a.flags.format === "json") {
      io.out(JSON.stringify(rows.map((r) => ({ ...r, configured: Boolean(cfg.bindings?.[r.name]) })), null, 2));
      return EXIT.OK;
    }
    const table = rows.map((r) => [r.name, r.status, cfg.bindings?.[r.name] ? "configured here" : "not in this config", describeGrants(r.grants)]);
    for (const line of columns(table)) io.out(line);
    if (!rows.length) io.out("No bindings. Run `mycobrain-memory init` first.");
    return EXIT.OK;
  });
}

export async function bindingRevoke(io: Io, argv: string[]): Promise<number> {
  const a = parseArgs(argv, { values: ["admin-url-ref", "owner-role"] });
  const name = a.positionals[0];
  if (!name || !BINDING_NAME.test(name)) throw new UsageError("binding revoke needs a binding name");
  return withOwner(io, a, async (db, cfg) => {
    await db.query("begin");
    let found = false;
    try {
      const row = await db.query(
        "select binding_id, status from memory.agent_bindings where tenant_id = memory.instance_tenant_id() and runtime_name = $1 for update", [name]);
      if (row.rows[0]) {
        found = true;
        const id = String(row.rows[0].binding_id);
        if (row.rows[0].status === "active") {
          await db.query("update memory.agent_bindings set status = 'disabled', disabled_at = now() where binding_id = $1", [id]);
        }
        const creds = await db.query(
          "update memory.credential_issuances set status = 'revoked', revoked_at = now() where binding_id = $1 and status = 'active' returning 1", [id]);
        const grants = await db.query(
          "update memory.capability_grants set revoked_at = now() where binding_id = $1 and revoked_at is null returning 1", [id]);
        io.out(`revoked binding ${name}: ${creds.rows.length} credential(s), ${grants.rows.length} grant(s); what it wrote stays`);
      }
      await db.query("commit");
    } catch (err) {
      await db.query("rollback").catch(() => undefined);
      throw err;
    }
    const file = credentialFile(io.env, name);
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
      io.out(`removed ${file}`);
    }
    if (cfg.bindings?.[name]) {
      const { [name]: _gone, ...rest } = cfg.bindings;
      void _gone;
      saveConfig(io.env, { ...cfg, bindings: rest, ...(cfg.binding === name ? { binding: undefined } : {}) });
      io.out(`removed bindings.${name} from the config`);
      if (cfg.binding === name) io.err(`mycobrain-memory: ${name} was the default binding; set another with \`mycobrain-memory config set binding <name>\`.`);
    }
    if (!found) {
      io.err(`mycobrain-memory: no binding named ${name} in the store`);
      return EXIT.FAIL;
    }
    io.out("Remove its hooks or MCP entry from any runtime you wired it into.");
    return EXIT.OK;
  });
}

export async function cmdBinding(io: Io, argv: string[]): Promise<number> {
  const [action, ...rest] = argv;
  if (action === "add") return bindingAdd(io, rest);
  if (action === "list") return bindingList(io, rest);
  if (action === "revoke") return bindingRevoke(io, rest);
  throw new UsageError("binding needs: add <name> --house <slug> [...] | list | revoke <name>");
}

