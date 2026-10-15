/**
 * `mycobrain-setup memory`: one command from nothing to working automatic
 * memory.
 *
 *   1. Database   local Postgres + pgvector (found, or started in Docker), or
 *                 any Postgres connection string (Supabase, Neon, RDS...)
 *   2. Memory     `mycobrain-memory init`, called in-process: schema, owner,
 *                 template houses, gateway login, one binding per runtime
 *   3. Wiring     hooks for Claude Code and Codex, MCP server entries for
 *                 Claude Code, Claude Desktop, Cursor, Windsurf and Codex.
 *                 A diff first, a backup of every file, a manifest of what
 *                 was added so `--uninstall` takes out exactly that
 *   4. Embeddings Ollama's nomic-embed-text when Ollama is there (never
 *                 installs Ollama itself)
 *   5. Worker     harvest provider from what is on PATH, and the launchd /
 *                 systemd service
 *   6. Self-check health, a write and a recall with the new binding, and
 *                 that check fact superseded by a clearly labeled result
 *
 * Interactive by default with sensible defaults; every answer has a flag, and
 * `--yes` takes the defaults without asking. `--dry-run` writes nothing
 * anywhere: no container, no database, no file.
 *
 * Everything that touches the machine (Docker, Ollama, the claude CLI, the
 * service manager, the database probe) is injected, so tests run the whole
 * flow against a temporary HOME.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { parseArgs, UsageError, type ParsedArgs } from "../args.js";
import { configPath, homeDir, loadConfig, saveConfig, type Env, type MemoryConfig, type ModelProviderName } from "../config.js";
import { EXIT, type Io } from "../context.js";
import { DEFAULT_EMBED_MODEL, DEFAULT_OLLAMA_URL, type FetchLike } from "../embed.js";
import { configDir, credentialFile, serviceUrlFile } from "../init.js";
import { slugify } from "../admin.js";
import { builtinTemplateIds, loadTemplate } from "../templates.js";
import { detectInstalled } from "../../install.js";
import {
  chooseDatabase, DbStop, defaultOsUser, realPortFree, realProbePostgres, CONTAINER, VOLUME,
  type DbChoice, type DbDeps,
} from "./database.js";
import { memoryDoctor, ollamaTags, renderRows } from "./doctor.js";
import {
  applyChanges, applyUninstall, codexDir, describeChange, loadManifest, manifestPath, planUninstall, planWiring, settleBackups,
  readFileOrNull, recordEntries, recordOriginals, saveManifest, SUPPORTED_RUNTIMES, HOOK_RUNTIMES,
  type Manifest, type ReadFile, type RunCommand, type WiringInputs,
} from "./wiring.js";

export const SETUP_USAGE = `usage: mycobrain-setup memory [options]

One command from nothing to working automatic memory.

  --database local|url        local Postgres + pgvector (default), or a connection string
  --database-url-ref REF      env:NAME or file:/path holding the connection string (implies url)
  --superuser-url-ref REF     a superuser connection, when the login above is not one
  --database-name NAME        local database name (default mycobrain_memory)
  --local-port N              look for local Postgres (or put the container) on this port
  --template ID|FILE          agency | design-studio | architecture-firm | solo-consultant | custom | a JSON file
  --business NAME             the business this memory serves
  --owner ID                  your id in memory (lowercase)
  --owner-name NAME           your name, as agents should refer to you
  --house SLUG[=Name]         a client house to create now (repeatable)
  --runtimes LIST             claude-code,codex,cursor,claude-desktop,windsurf (default: the ones installed)
  --harvest PROVIDER          claude-cli | codex-cli | none (default: what is on PATH)
  --command CMD               how hooks call the CLI (default: mycobrain-memory, or this script by path)
  --no-hooks                  do not wire Claude Code / Codex hooks
  --no-mcp                    do not add MCP server entries
  --no-service                do not install the background worker service
  --no-ollama                 skip the Ollama embeddings step
  --yes, -y                   take every default without asking
  --dry-run                   show what would happen; write nothing anywhere
  --uninstall                 remove the hooks, MCP entries and service setup added
`;

export interface SetupDeps extends DbDeps {
  io: Io;
  platform: NodeJS.Platform;
  now(): Date;
  read: ReadFile;
  fetchImpl?: FetchLike;
  /** The mycobrain-memory command line, in-process (init, health, write, recall). */
  cli(argv: string[], io: Io): Promise<number>;
  installService(io: Io): Promise<number>;
  uninstallService(io: Io): Promise<number>;
  /** `ollama pull <model>`, with its progress on the terminal. Returns the exit status. */
  ollamaPull(model: string): number;
  /** How hooks call the CLI, and how clients start the MCP server. */
  commands(): { hook: string; mcp: { command: string; args: string[] }; onPath: boolean };
}

interface Options {
  yes: boolean;
  dryRun: boolean;
  interactive: boolean;
  args: ParsedArgs;
}

class Out {
  constructor(private io: Io) {}
  line(text = "") { this.io.out(text); }
  step(n: number, total: number, title: string) { this.io.out(`\n${n}/${total}  ${title}`); }
  say(text: string) { this.io.out(`      ${text}`); }
}

function parse(argv: string[]): ParsedArgs {
  return parseArgs(argv, {
    values: ["database", "database-url-ref", "superuser-url-ref", "database-name", "local-port", "template", "business",
      "owner", "owner-name", "runtimes", "runtime", "harvest", "command"],
    multi: ["house"],
    switches: ["yes", "dry-run", "no-hooks", "no-mcp", "no-service", "no-ollama", "uninstall", "help"],
    aliases: { y: "yes", h: "help" },
  });
}

async function ask(o: Options, io: Io, question: string, fallback = ""): Promise<string> {
  if (!o.interactive || !io.prompt) return fallback;
  const a = await io.prompt(fallback ? `${question} [${fallback}]: ` : `${question}: `);
  return a.trim() || fallback;
}

async function confirm(o: Options, io: Io, question: string, def: boolean): Promise<boolean> {
  if (o.yes || !o.interactive || !io.prompt) return o.yes ? true : def;
  const a = (await io.prompt(`${question} [${def ? "Y/n" : "y/N"}]: `)).trim().toLowerCase();
  if (!a) return def;
  return a.startsWith("y");
}

/** Runtimes installed on this machine (config directories or CLIs on PATH). */
export function detectRuntimes(deps: Pick<SetupDeps, "which" | "platform">, env: Env): string[] {
  const home = homeDir(env);
  const found = new Set(detectInstalled({ platform: deps.platform, home, appData: env.APPDATA, cwd: home, scope: "user" }).map((c) => c.key));
  if (deps.which("claude")) found.add("claude-code");
  if (deps.which("codex") || fs.existsSync(codexDir({ home, codexHome: env.CODEX_HOME }))) found.add("codex");
  return SUPPORTED_RUNTIMES.filter((r) => found.has(r));
}

export function harvestProvider(deps: Pick<SetupDeps, "which">, flag?: string): { provider: ModelProviderName; why: string } {
  if (flag) {
    if (!["claude-cli", "codex-cli", "none", "anthropic-api", "openai-api"].includes(flag)) throw new UsageError("--harvest must be claude-cli, codex-cli, anthropic-api, openai-api or none");
    return { provider: flag as ModelProviderName, why: "as asked" };
  }
  if (deps.which("claude")) return { provider: "claude-cli", why: "`claude` is on PATH: harvest runs on your Claude subscription, no key" };
  if (deps.which("codex")) return { provider: "codex-cli", why: "`codex` is on PATH: harvest runs on your Codex subscription, no key" };
  return {
    provider: "none",
    why: "neither `claude` nor `codex` is on PATH, so harvest is off. Agents still write facts as they work; "
      + "to harvest finished sessions later, install one and run `mycobrain-memory config set harvest.provider claude-cli`, "
      + "or use an API key: `config set harvest.provider anthropic-api` (key from env:ANTHROPIC_API_KEY).",
  };
}

// ── the flow ──────────────────────────────────────────────────────────────

export async function runMemorySetup(deps: SetupDeps, argv: string[]): Promise<number> {
  const io = deps.io;
  let args: ParsedArgs;
  try {
    args = parse(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`mycobrain-setup memory: ${err.message}`);
      io.err(SETUP_USAGE);
      return EXIT.USAGE;
    }
    throw err;
  }
  if (args.switches.has("help")) {
    io.out(SETUP_USAGE);
    return EXIT.OK;
  }
  const o: Options = {
    yes: args.switches.has("yes"),
    dryRun: args.switches.has("dry-run"),
    interactive: !args.switches.has("yes") && Boolean(io.prompt),
    args,
  };
  try {
    if (args.switches.has("uninstall")) return await uninstall(deps, o);
    return await install(deps, o);
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`mycobrain-setup memory: ${err.message}`);
      return EXIT.USAGE;
    }
    if (err instanceof DbStop) {
      io.err(`\n${err.message}`);
      for (const l of err.lines) io.err(l);
      io.err("Nothing was changed on this machine's agent configs.");
      return EXIT.FAIL;
    }
    io.err(`mycobrain-setup memory failed: ${(err as Error).message}`);
    return EXIT.FAIL;
  }
}

interface Answers {
  business: string;
  owner: string;
  ownerName: string;
  template: string;
  houses: string[];
  runtimes: string[];
  database: "local" | "url";
  databaseUrlRef?: string;
  superuserUrlRef?: string;
  databaseName: string;
  localPort?: number;
}

async function gather(deps: SetupDeps, o: Options): Promise<Answers> {
  const io = deps.io;
  const f = o.args.flags;
  let database: "local" | "url" = f["database-url-ref"] ? "url" : "local";
  if (f.database) {
    if (f.database !== "local" && f.database !== "url") throw new UsageError("--database must be local or url");
    database = f.database;
  } else if (o.interactive) {
    const a = await ask(o, io, "Database: local (Postgres on this machine, or Docker) or url (Supabase, Neon, RDS, any Postgres)", "local");
    if (a !== "local" && a !== "url") throw new UsageError("answer local or url");
    database = a;
  }
  let databaseUrlRef = f["database-url-ref"];
  if (database === "url" && !databaseUrlRef && o.interactive) {
    io.out("Give a reference to the connection string, not the string itself: env:NAME or file:/path.");
    databaseUrlRef = await ask(o, io, "Connection string reference", "env:MYCOBRAIN_DATABASE_URL");
  }
  if (database === "url" && !databaseUrlRef) throw new UsageError("--database url needs --database-url-ref env:NAME or file:/path");
  for (const [flag, ref] of [["database-url-ref", databaseUrlRef], ["superuser-url-ref", f["superuser-url-ref"]]] as const) {
    if (ref && !/^(env|file):./.test(ref)) throw new UsageError(`--${flag} must be env:NAME or file:/path; a connection string is never a flag`);
  }

  let business = f.business ?? "";
  if (!business) business = await ask(o, io, "Business name (e.g. Verdant Grove Landscape Architecture)");
  if (!business.trim()) throw new UsageError("--business is required (or run without --yes to be asked)");
  let ownerName = f["owner-name"] ?? "";
  if (!ownerName) ownerName = await ask(o, io, "Your name, as agents should refer to you");
  let owner = f.owner ?? "";
  if (!owner) owner = await ask(o, io, "Your id in memory (lowercase)", slugify(ownerName.split(/\s+/)[0] ?? "").replace(/-/g, "") || "");
  if (!owner.trim()) throw new UsageError("--owner is required (or run without --yes to be asked)");

  let template = f.template ?? "";
  if (!template) {
    if (o.interactive) io.out(`Templates: ${builtinTemplateIds().join(", ")} (or a path to a template JSON file).`);
    template = await ask(o, io, "Template", "agency");
  }
  const loaded = loadTemplate(template, homeDir(io.env));
  let houses = o.args.lists.house ?? [];
  if (!houses.length && o.interactive && loaded.template.houseStrategy === "per_client") {
    const a = await ask(o, io, "Client houses to create now, comma separated slugs (Enter to add them later)");
    houses = a.split(",").map((s) => s.trim()).filter(Boolean);
  }

  const detected = detectRuntimes(deps, io.env);
  let runtimeArg = f.runtimes ?? f.runtime ?? "";
  if (!runtimeArg) {
    const def = (detected.length ? detected : ["claude-code"]).join(",");
    runtimeArg = await ask(o, io, `Agent runtimes to connect (${SUPPORTED_RUNTIMES.join(", ")})`, def);
  }
  const runtimes = [...new Set(runtimeArg.split(",").map((r) => r.trim()).filter(Boolean))];
  for (const r of runtimes) {
    if (!SUPPORTED_RUNTIMES.includes(r)) throw new UsageError(`unknown runtime ${r}; choose from ${SUPPORTED_RUNTIMES.join(", ")}`);
  }
  if (!runtimes.length) throw new UsageError("--runtimes needs at least one runtime");

  const localPort = f["local-port"] ? Number(f["local-port"]) : undefined;
  if (localPort !== undefined && !(Number.isInteger(localPort) && localPort > 0 && localPort < 65536)) throw new UsageError("--local-port must be a port number");
  return {
    business: business.trim(), owner: owner.trim().toLowerCase(), ownerName: ownerName.trim(), template, houses, runtimes,
    database, databaseUrlRef, superuserUrlRef: f["superuser-url-ref"], databaseName: f["database-name"] ?? "mycobrain_memory", localPort,
  };
}

/** Run a mycobrain-memory command with its output captured (and optionally echoed, indented). */
async function captured(deps: SetupDeps, argv: string[], echo: boolean, extraEnv: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const io: Io = {
    ...deps.io,
    env: { ...deps.io.env, ...extraEnv },
    out: (t) => { out.push(t); if (echo) deps.io.out(indent(t)); },
    err: (t) => { err.push(t); if (echo) deps.io.err(indent(t)); },
    prompt: undefined,
    readStdin: async () => "",
    fetchImpl: deps.fetchImpl ?? deps.io.fetchImpl,
  };
  const code = await deps.cli(argv, io);
  return { code, out: out.join("\n"), err: err.join("\n") };
}

function indent(t: string): string {
  return t.split("\n").map((l) => (l ? `      ${l}` : l)).join("\n");
}

function wiringInputs(deps: SetupDeps, runtimes: string[], o: Options): WiringInputs {
  const env = deps.io.env;
  const cmds = deps.commands();
  let hook = o.args.flags.command || cmds.hook;
  // A custom config location must reach the hooks too, or they read the default one.
  if (env.MYCOBRAIN_MEMORY_CONFIG && !/MYCOBRAIN_MEMORY_CONFIG=/.test(hook)) hook = `MYCOBRAIN_MEMORY_CONFIG=${shellQuote(configPath(env))} ${hook}`;
  return {
    home: homeDir(env),
    platform: deps.platform,
    appData: env.APPDATA,
    codexHome: env.CODEX_HOME,
    runtimes,
    hooks: !o.args.switches.has("no-hooks"),
    mcp: !o.args.switches.has("no-mcp"),
    hookCommand: hook,
    mcpServer: cmds.mcp,
    serviceUrlFile: serviceUrlFile(env),
    credentialFile: (r) => credentialFile(env, r),
    claudeCli: Boolean(deps.which("claude")),
  };
}

function shellQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`;
}

const runner = (deps: SetupDeps): RunCommand => (cmd, args) => deps.run(cmd, args);

async function install(deps: SetupDeps, o: Options): Promise<number> {
  const io = deps.io;
  const out = new Out(io);
  const env = io.env;
  const total = 6;
  out.line(o.dryRun ? "Myco memory setup (dry run: nothing is written anywhere)" : "Myco memory setup");
  const a = await gather(deps, o);
  const cfgDir = configDir(env);

  out.line("");
  out.line(`  Business:  ${a.business}`);
  out.line(`  Owner:     ${a.ownerName ? `${a.ownerName} (${a.owner})` : a.owner}`);
  out.line(`  Template:  ${a.template}`);
  out.line(`  Database:  ${a.database === "local" ? `local (database ${a.databaseName})` : `connection string from ${a.databaseUrlRef}`}`);
  out.line(`  Runtimes:  ${a.runtimes.join(", ")}`);
  out.line(`  Worker:    ${serviceSummary(deps.platform, o)}`);
  out.line(`  Config:    ${configPath(env)}`);
  if (!o.dryRun && !(await confirm(o, io, "Set this up?", true))) {
    out.line("Nothing was changed.");
    return EXIT.OK;
  }

  // 1. Database.
  out.step(1, total, "Database");
  const choice: DbChoice | null = await chooseDatabase(deps, {
    mode: a.database, databaseUrlRef: a.databaseUrlRef, superuserUrlRef: a.superuserUrlRef, databaseName: a.databaseName,
    localPort: a.localPort, configDir: cfgDir, platform: deps.platform, env, dryRun: o.dryRun, read: deps.read,
    say: (l) => out.say(l), confirm: (q, d) => confirm(o, io, q, d),
  });
  if (!choice) {
    out.line("No database chosen; nothing was changed. Run again with --database url to use a hosted Postgres.");
    return EXIT.FAIL;
  }
  out.say(`Memory will live in: ${choice.summary}`);

  // 2. Memory (init, in-process).
  out.step(2, total, "Memory store");
  const binding = a.runtimes.find((r) => (HOOK_RUNTIMES as readonly string[]).includes(r)) ?? a.runtimes[0];
  if (choice.skipInit) {
    out.say(`(dry run) would run mycobrain-memory init for ${a.business} once the database is up: schema 0001-0011, owner ${a.owner}, template ${a.template}, bindings ${a.runtimes.join(", ")}`);
  } else {
    const initArgs = ["init", "--yes", "--no-next-steps", "--database-url-ref", choice.databaseUrlRef,
      ...(choice.superuserUrlRef ? ["--superuser-url-ref", choice.superuserUrlRef] : []),
      "--business", a.business, "--owner", a.owner, ...(a.ownerName ? ["--owner-name", a.ownerName] : []),
      "--template", a.template, ...a.houses.flatMap((h) => ["--house", h]), "--runtime", a.runtimes.join(","),
      ...(o.dryRun ? ["--dry-run"] : [])];
    const r = await captured(deps, initArgs, true, choice.env ?? {});
    if (r.code !== EXIT.OK) {
      io.err("init did not finish; agent configs were not touched. Fix the cause above and run setup again (finished steps are skipped).");
      return EXIT.FAIL;
    }
  }

  // 3. Wiring.
  out.step(3, total, "Connect your agents");
  const w = wiringInputs(deps, a.runtimes, o);
  if (!deps.commands().onPath && !o.args.flags.command) {
    out.say("`mycobrain-memory` is not on your PATH, so hooks call this copy by its full path.");
    out.say("For a stable path: npm install -g @mycobrain/mcp-server, then run setup again.");
  }
  const changes = planWiring(w, deps.read);
  if (!changes.length) {
    out.say("Already wired: every hook and MCP entry is in place.");
  } else {
    for (const c of changes) for (const l of describeChange(c, w.home)) out.say(l);
    out.say("No secret is written into these files: MCP entries name 0600 files under " + `${cfgDir}/credentials` + " instead.");
  }
  let manifest = loadManifest(cfgDir);
  if (changes.length && !o.dryRun) {
    if (await confirm(o, io, "Write these changes (each file is backed up first)?", true)) {
      const res = applyChanges(changes, deps.now(), runner(deps));
      for (const n of res.notes) out.say(n);
      for (const b of res.backups) out.say(`backup: ${b}`);
      out.say(`wrote ${res.written.length} file(s)`);
      manifest = recordOriginals(recordEntries(manifest, changes.map((c) => c.entry), deps.now()), res.originals);
      manifest.backups = [...(manifest.backups ?? []), ...res.backups];
    } else {
      out.say("Skipped. `mycobrain-memory hooks print --runtime claude-code` shows the hook config to add by hand.");
    }
  } else if (changes.length) {
    out.say("(dry run) nothing written");
  }
  if (choice.local && !o.dryRun) manifest.local = choice.local;
  if (!o.dryRun) saveManifest(cfgDir, manifest);

  // 4. Embeddings.
  out.step(4, total, "Embeddings (recall by meaning)");
  await embeddings(deps, o, out);

  // 5. Worker.
  out.step(5, total, "Background worker");
  const harvest = harvestProvider(deps, o.args.flags.harvest);
  out.say(`Harvest provider: ${harvest.provider} (${harvest.why})`);
  out.say("Dream (duplicate, conflict and dossier proposals) is off; turn it on with `mycobrain-memory config set dream.enabled true`.");
  if (!o.dryRun && !choice.skipInit) {
    const cfg = loadConfig(env);
    const next: MemoryConfig = {
      ...cfg,
      harvest: { ...(cfg.harvest ?? {}), provider: harvest.provider },
      dream: { ...(cfg.dream ?? {}), enabled: cfg.dream?.enabled ?? false },
    };
    saveConfig(env, next);
  }
  if (o.args.switches.has("no-service")) {
    out.say("Service skipped (--no-service). Run the worker yourself: mycobrain-memory worker");
  } else if (o.dryRun) {
    out.say(`(dry run) would install the worker as a ${deps.platform === "darwin" ? "launchd agent" : "systemd user service"}`);
  } else if (await confirm(o, io, "Install the worker as a background service (harvest, embeddings, outbox)?", true)) {
    const code = await deps.installService({ ...io, prompt: undefined });
    if (code === EXIT.OK) {
      manifest = loadManifest(cfgDir);
      manifest.service = { installed: true, platform: deps.platform === "darwin" ? "launchd" : "systemd" };
      saveManifest(cfgDir, manifest);
      out.say("Worker service installed.");
    } else {
      out.say("The service did not install (see above). Run `mycobrain-memory service install` later, or `mycobrain-memory worker` in a terminal.");
    }
  } else {
    out.say("Skipped. Later: mycobrain-memory service install");
  }

  // 6. Self-check.
  out.step(6, total, "Self-check");
  if (o.dryRun || choice.skipInit) {
    out.say("(dry run) would run health, write a setup-check fact, recall it, and supersede it with the result");
    finish(out, a, o);
    return EXIT.OK;
  }
  const ok = await selfCheck(deps, out, binding, cfgDir);
  finish(out, a, o);
  return ok ? EXIT.OK : EXIT.FAIL;
}

/** What step 5 will do about the background service, stated before anything is changed. */
export function serviceSummary(platform: NodeJS.Platform, o: Pick<Options, "args" | "yes" | "interactive">): string {
  if (o.args.switches.has("no-service")) return "not installed (--no-service); run `mycobrain-memory worker` yourself";
  const what = platform === "darwin"
    ? "a launchd agent (~/Library/LaunchAgents/dev.mycobrain.memory-worker.plist)"
    : "a systemd user service (mycobrain-memory-worker.service)";
  return o.yes || !o.interactive
    ? `installed as ${what}; pass --no-service to skip`
    : `offered as ${what} (you are asked first)`;
}

async function embeddings(deps: SetupDeps, o: Options, out: Out): Promise<void> {
  if (o.args.switches.has("no-ollama")) {
    out.say("Skipped (--no-ollama). Recall matches words until an embedder is set up.");
    return;
  }
  const cfg = (() => { try { return loadConfig(deps.io.env); } catch { return {} as MemoryConfig; } })();
  const base = (cfg.embed?.url || cfg.ollamaUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const model = cfg.embed?.model || cfg.embedModel || DEFAULT_EMBED_MODEL;
  const tags = await ollamaTags(base, deps.fetchImpl ?? deps.io.fetchImpl);
  const cli = deps.which("ollama");
  const fallback = [
    "Without it, recall still works: it matches the words in your prompt against stored facts.",
    "OpenAI instead: mycobrain-memory config set embed.provider openai (key from env:OPENAI_API_KEY);",
    "per-prompt recall by meaning still needs Ollama.",
  ];
  if (!tags) {
    if (cli) {
      out.say(`Ollama is installed but not answering at ${base}. Start it (\`ollama serve\`, or \`brew services start ollama\`), then:`);
      out.say(`  ollama pull ${model}`);
    } else {
      out.say(`Ollama is not installed. For recall by meaning, install it from https://ollama.com, then: ollama pull ${model}`);
    }
    for (const l of fallback) out.say(l);
    return;
  }
  if (tags.some((m) => m === model || m.startsWith(`${model}:`))) {
    out.say(`Ollama has ${model}: recall matches on meaning as well as words.`);
    return;
  }
  if (o.dryRun) {
    out.say(`(dry run) would offer: ollama pull ${model}`);
    return;
  }
  if (!cli) {
    out.say(`Ollama answers at ${base} but the ollama command is not on PATH; pull ${model} with it, then recall uses meaning too.`);
    return;
  }
  if (await confirm(o, deps.io, `Pull ${model} for Ollama now (about 270 MB)?`, true)) {
    const status = deps.ollamaPull(model);
    out.say(status === 0 ? `Pulled ${model}.` : `ollama pull ${model} failed (exit ${status}); run it yourself later.`);
  } else {
    out.say(`Skipped. Later: ollama pull ${model}`);
    for (const l of fallback) out.say(l);
  }
}

/** Health, then a write and a recall with the new binding; the check fact is superseded by its result. */
async function selfCheck(deps: SetupDeps, out: Out, binding: string, cfgDir: string): Promise<boolean> {
  const health = await captured(deps, ["health", "--as", binding], false);
  let report: Record<string, unknown> = {};
  try {
    report = JSON.parse(health.out) as Record<string, unknown>;
  } catch {
    report = {};
  }
  if (health.code !== EXIT.OK) {
    out.say(`health: FAIL ${String(report.error ?? health.err ?? "").split("\n")[0]}`);
    return false;
  }
  out.say(`health: ok (store reachable as ${binding}; ${report.readable_assertions ?? "?"} readable facts; embedder ${report.embedder ?? "?"})`);

  const nonce = Array.from({ length: 10 }, () => "abcdefghijkmnpqrstuvwxyz"[Math.floor(Math.random() * 24)]).join("");
  const date = deps.now().toISOString().slice(0, 10);
  const manifest = loadManifest(cfgDir);
  const writeArgs = (text: string, supersedes?: string, reason?: string) => ["write", "--as", binding, "--ref", "mycobrain-setup/self-check",
    "--fact-type", "assertion", "--assertion-type", "event", "--domain", "systems", "--volatility", "perishable",
    "--house", "unassigned", "--text", text, ...(supersedes ? ["--supersedes", supersedes, "--supersede-reason", reason ?? "setup check"] : [])];
  const checkText = `Setup check (safe to ignore): mycobrain-setup wrote this fact to confirm write and recall work, ${date}, check ${nonce}.`;
  let w = await captured(deps, writeArgs(checkText, manifest.selfCheckId, "replaced by a newer setup check"), false);
  if (w.code !== EXIT.OK && manifest.selfCheckId) w = await captured(deps, writeArgs(checkText), false);
  const written = parseJson(w.out);
  if (w.code !== EXIT.OK || written?.outcome !== "committed") {
    out.say(`write: FAIL ${(w.err || w.out).split("\n")[0]}`);
    return false;
  }
  const id = String(written.assertion_id);
  out.say(`write: ok (assertion ${id.slice(0, 8)}, house unassigned)`);

  const r = await captured(deps, ["recall", "--as", binding, "-q", `setup check ${nonce}`, "--no-semantic", "--format", "json", "-n", "5"], false);
  const results = (parseJson(r.out)?.results ?? []) as Array<{ assertion_id: string }>;
  const found = results.some((x) => x.assertion_id === id);
  out.say(found ? "recall: ok (the fact came back by its words)" : `recall: FAIL (the fact just written did not come back${r.err ? `: ${r.err.split("\n")[0]}` : ""})`);
  if (!found) return false;

  const done = await captured(deps, writeArgs(
    `Setup check passed (safe to ignore): mycobrain-setup confirmed write and recall for binding ${binding} on ${date}.`, id, "setup check finished"), false);
  const result = parseJson(done.out);
  if (done.code === EXIT.OK && result?.outcome === "committed") {
    const m = loadManifest(cfgDir);
    m.selfCheckId = String(result.assertion_id);
    saveManifest(cfgDir, m);
    out.say("cleanup: the check fact is superseded by a one-line \"setup check passed\" record (perishable, house unassigned)");
  } else {
    out.say(`cleanup: could not supersede the check fact (${(done.err || done.out).split("\n")[0]}); it is labeled "Setup check (safe to ignore)"`);
  }
  return true;
}

function parseJson(text: string): Record<string, unknown> | null {
  const t = text.trim();
  try {
    return JSON.parse(t) as Record<string, unknown>;
  } catch {
    // A single JSON line after other output: take the last line.
    try {
      return JSON.parse(t.split("\n").pop() ?? "") as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

function finish(out: Out, a: Answers, o: Options): void {
  const hooked = a.runtimes.filter((r) => (HOOK_RUNTIMES as readonly string[]).includes(r));
  out.line("");
  out.line(o.dryRun ? "Dry run finished. Run without --dry-run to set it up." : `Memory for ${a.business} is set up.`);
  out.line("");
  out.line("What happens now:");
  if (hooked.length && !o.args.switches.has("no-hooks")) {
    out.line(`  - New ${hooked.join(" and ")} sessions open with what memory knows, and each prompt recalls related facts.`);
    out.line("  - When a session ends it is queued; the worker reads it and files the durable facts.");
  }
  const mcpOnly = a.runtimes.filter((r) => !hooked.includes(r));
  if (mcpOnly.length && !o.args.switches.has("no-mcp")) {
    out.line(`  - ${mcpOnly.join(", ")}: restart the app; the ${"myco-memory"} MCP server offers brain_memory_context and brain_memory_write.`);
  }
  out.line("  - Restart any agent that is already open so it picks up the new hooks and servers.");
  out.line("");
  out.line("Add your clients and their projects (owner only; agents cannot widen their own scope):");
  out.line('  mycobrain-memory house add <slug> "<Client Name>"');
  out.line('  mycobrain-memory entity add "<Name>" --kind <kind> --house <slug>');
  out.line("Check on it any time:  mycobrain-doctor --memory     Undo the wiring:  mycobrain-setup memory --uninstall");
}

// ── uninstall ─────────────────────────────────────────────────────────────

async function uninstall(deps: SetupDeps, o: Options): Promise<number> {
  const io = deps.io;
  const out = new Out(io);
  const cfgDir = configDir(io.env);
  if (!fs.existsSync(manifestPath(cfgDir))) {
    out.line(`Nothing to uninstall: no ${manifestPath(cfgDir)} (setup has not wired anything on this machine).`);
    return EXIT.OK;
  }
  const m = loadManifest(cfgDir);
  const changes = planUninstall(m, deps.read, Boolean(deps.which("claude")));
  out.line(o.dryRun ? "Uninstall (dry run: nothing is written)" : "Uninstall: removes what setup added, and nothing else");
  const home = homeDir(io.env);
  if (!changes.length) out.say("No hook or MCP entry from setup is left in any file.");
  for (const c of changes) for (const l of describeChange(c, home)) out.say(l);
  if (m.service?.installed) out.say(`Worker service (${m.service.platform ?? "service"}) will be uninstalled.`);
  if (o.dryRun) return EXIT.OK;
  if (!(await confirm(o, io, "Remove these?", true))) {
    out.line("Nothing was changed.");
    return EXIT.OK;
  }
  const res = applyUninstall(changes, deps.now(), runner(deps));
  for (const n of res.notes) out.say(n);
  // Backups of a file that is exactly as it was before setup are redundant;
  // any other backup is kept and named, since it may be the only copy.
  const settled = settleBackups(m, [...(m.backups ?? []), ...res.backups], deps.read);
  if (settled.removed.length) {
    out.say(`removed ${settled.removed.length} backup${settled.removed.length === 1 ? "" : "s"} of files now exactly as they were before setup`);
  }
  for (const b of settled.kept) out.say(`kept backup: ${b} (the file differs from before setup)`);
  if (m.service?.installed) {
    const code = await deps.uninstallService({ ...io, prompt: undefined });
    out.say(code === EXIT.OK ? "Worker service removed." : "Could not remove the worker service; run `mycobrain-memory service uninstall`.");
  }
  const kept: Manifest = {
    ...m, entries: [], service: undefined, originals: undefined, updatedAt: deps.now().toISOString(),
    backups: settled.kept.filter((b) => fs.existsSync(b)),
  };
  saveManifest(cfgDir, kept);
  out.line("");
  out.line("Removed. Your memory itself is untouched:");
  out.line(`  - config and credentials: ${cfgDir} (delete the directory to forget them)`);
  if (m.local?.kind === "docker") {
    out.line(`  - the database runs in Docker: docker rm -f ${CONTAINER}   (docker volume rm ${VOLUME} deletes the data for good)`);
  } else {
    out.line("  - the database: drop it yourself if you no longer want it (back it up first with `mycobrain-memory backup`)");
  }
  return EXIT.OK;
}

// ── the real machine ──────────────────────────────────────────────────────

function which(cmd: string): string | null {
  const r = spawnSync(process.platform === "win32" ? "where" : "which", [cmd], { encoding: "utf8" });
  return r.status === 0 ? (r.stdout.trim().split("\n")[0] || null) : null;
}

/** This package's mycobrain-memory entry point, resolved through npm's bin symlink. */
export function memoryScript(): string {
  const here = new URL("../main.js", import.meta.url).pathname;
  try {
    return fs.realpathSync(here);
  } catch {
    return here;
  }
}

export function realCommands(): { hook: string; mcp: { command: string; args: string[] }; onPath: boolean } {
  const onPath = Boolean(which("mycobrain-memory"));
  const hook = onPath ? "mycobrain-memory" : `${shellQuote(process.execPath)} ${shellQuote(memoryScript())}`;
  const mcp = which("mycobrain-mcp") ? { command: "mycobrain-mcp", args: [] } : { command: "npx", args: ["-y", "@mycobrain/mcp-server"] };
  return { hook, mcp, onPath };
}

export async function realDeps(io: Io): Promise<SetupDeps> {
  const { run } = await import("../main.js");
  const { cmdService } = await import("../worker/service.js");
  return {
    io,
    platform: process.platform,
    now: () => new Date(),
    read: readFileOrNull,
    which,
    run: (cmd, args) => {
      const r = spawnSync(cmd, args, { encoding: "utf8" });
      return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error ? r.error.message : "") };
    },
    probePostgres: realProbePostgres,
    portFree: realPortFree,
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    osUser: defaultOsUser,
    cli: run,
    installService: (sio) => cmdService(sio, ["install"], memoryScript()),
    uninstallService: (sio) => cmdService(sio, ["uninstall"], memoryScript()),
    ollamaPull: (model) => spawnSync("ollama", ["pull", model], { stdio: "inherit" }).status ?? 1,
    commands: realCommands,
  };
}

/** `mycobrain-doctor --memory` and the memory section of plain `mycobrain-doctor`. */
export async function runMemoryDoctor(io: Io): Promise<{ fails: number; warns: number }> {
  const rows = await memoryDoctor({ env: io.env, fetchImpl: io.fetchImpl });
  io.out("  Memory");
  for (const l of renderRows(rows)) io.out(l);
  return { fails: rows.filter((r) => r.status === "fail").length, warns: rows.filter((r) => r.status === "warn").length };
}
