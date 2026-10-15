#!/usr/bin/env node
/**
 * mycobrain-memory: one command line onto the portable memory store.
 *
 * Every runtime, every hook and every shell call goes through this, which is
 * what makes it one memory rather than several integrations that happen to
 * point at the same database.
 *
 *   mycobrain-memory recall -q "..."                read the store, ranked
 *   mycobrain-memory write --ref slug --text "..."  land one durable fact
 *   mycobrain-memory dossier "<entity>"             the standing brief on one entity
 *   mycobrain-memory history <assertion-id|ref>     what a fact replaced or was replaced by, and why
 *   mycobrain-memory health                         count, last write, outbox, embedder
 *   mycobrain-memory outbox list|drain|dismiss      writes saved while the store was down
 *   mycobrain-memory hook session-start|prompt|session-end   agent hooks (read JSON on stdin)
 *   mycobrain-memory hooks print --runtime claude-code|codex  the hook config to add
 *   mycobrain-memory config path|show|set           the config file (never holds a credential)
 *   mycobrain-memory worker [--once] [--only task]  the background worker (harvest, embed, outbox, Dream, backup)
 *   mycobrain-memory dream [--dry-run]              one Dream pass now; proposes, never applies
 *   mycobrain-memory review list|approve|reject     the human end of Dream
 *   mycobrain-memory backup                         pg_dump the memory schema, with rotation
 *   mycobrain-memory service print|install|uninstall  run the worker under launchd or systemd
 *   mycobrain-memory init [flags]                   an empty database to a working memory for one business
 *   mycobrain-memory setup [flags]                  the whole install (same as `mycobrain-setup memory`)
 *   mycobrain-memory template list|show|validate|interview   starter templates, and a custom one
 *   mycobrain-memory house add|list, entity add     the owner's houses and entities (admin connection)
 *   mycobrain-memory binding add|list|revoke        client-scoped agent bindings (admin connection)
 *
 * Exit codes: 0 ok, 1 refused or failed, 2 usage, 3 outbox unavailable,
 * 75 queued locally (not yet in the store). Hooks always exit 0.
 */
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import readline from "node:readline/promises";
import { UsageError, parseArgs } from "./args.js";
import { cmdConfig, cmdDossier, cmdHealth, cmdHistory, cmdOutbox, cmdRecall, cmdWrite } from "./commands.js";
import { ConfigError } from "./config.js";
import { EXIT, MemoryUnavailable, type Io } from "./context.js";
import { redactError } from "./db.js";
import { hookPrompt, hookSessionEnd, hookSessionStart, hooksPrint } from "./hooks.js";
import { cmdEntity, cmdHouse } from "./admin.js";
import { cmdBinding } from "./bindings.js";
import { cmdInit } from "./init.js";
import { cmdTemplate } from "./interview.js";
import { TemplateError } from "./templates.js";
import { cmdReview } from "./worker/review.js";
import { cmdService } from "./worker/service.js";
import { cmdBackup, cmdDream, cmdWorker } from "./worker/worker.js";

export const USAGE = `usage: mycobrain-memory <command> [options]

commands:
  recall    -q <query> [-n N] [--house slug] [--entity name] [--fact-type t] [--width N]
            [--heading text] [--no-semantic] [--format text|json] [--as binding]
  write     --text "..." | --text - [--ref slug] [--fact-type assertion|entity_record|lesson]
            [--assertion-type t] [--domain d] [--house slug] [--entity name] [--entity-kind k]
            [--relation r] [--lifecycle l] [--volatility v] [--sensitivity s]
            [--event-date YYYY-MM-DD] [--supersedes id --supersede-reason text] [--as binding]
  dossier   <entity> [--format text|json]
  history   <assertion-id|ref> [-n N] [--format text|json] [--as binding]
  health
  outbox    list | drain [--limit N] [--max-seconds S] | dismiss --id N --note "..."
  hook      session-start | prompt | session-end   [--as binding]   (agent JSON on stdin)
  hooks     print --runtime claude-code|codex
  config    path | show | set <key> <value>
  worker    [--once] [--only harvest,embed,outbox,dream,backup]
  dream     [--dry-run] [--kind duplicate,conflict,staleness,relationship,dossier,pattern]
  review    list [--kind k] [--status open|approved|rejected|applied|all] [--format json]
            | approve <id> [--note text] | reject <id> --note text   [--as binding]
  backup
  service   print | install | uninstall [--platform launchd|systemd]
  setup     [--database local|url] [--database-url-ref ref] [--template id] [--runtimes list] [--yes]
            [--dry-run] [--uninstall] ...   (same as \`mycobrain-setup memory\`; --help for all flags)
  init      [--database-url-ref env:NAME|file:path] [--superuser-url-ref ref] [--business name]
            [--owner id] [--owner-name name] [--template id|file] [--house slug[=Name]]...
            [--runtime claude-code,codex] [--owner-role r] [--service-role r] [--yes] [--dry-run]
  template  list | show <id|file> [--format json] | validate <file>...
            | interview [--business name] [--does ...] [--clients ...] [--separate ...]
              [--costly ...] [--tools ...] [--out file] [--yes]
  house     add <slug> ["Display Name"] | list   [--admin-url-ref ref]
  entity    add "<Name>" --kind <kind> --house <slug>   [--admin-url-ref ref]
  binding   add <name> --house <slug> [--house ...] | --all-houses
              [--read normal|internal] [--write normal|internal|none] [--capability propose|admin]
              [--print] [--runtime claude-code|codex|cursor|claude-desktop|windsurf]
            | list | revoke <name>   [--admin-url-ref ref] [--owner-role r]

--as <binding> works before or after the command.
`;

function readStdinOnce(): () => Promise<string> {
  let cached: Promise<string> | null = null;
  return () => {
    if (!cached) {
      cached = (async () => {
        if (process.stdin.isTTY) return "";
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
        return Buffer.concat(chunks).toString("utf8");
      })();
    }
    return cached;
  };
}

/**
 * Questions for interactive commands (init, template interview). On a
 * terminal, one readline question at a time; with piped input, one line of
 * stdin per question, so answers can be scripted.
 */
function stdinPrompter(readStdin: () => Promise<string>): (q: string) => Promise<string> {
  let lines: string[] | null = null;
  return async (question: string) => {
    if (process.stdin.isTTY) {
      // One interface per question, closed at once: an open one keeps the process alive.
      const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
      try {
        return (await rl.question(question)).trim();
      } finally {
        rl.close();
      }
    }
    process.stderr.write(question);
    if (lines === null) lines = (await readStdin()).split(/\r?\n/);
    const answer = lines.shift() ?? "";
    process.stderr.write(answer + "\n");
    return answer.trim();
  };
}

export function processIo(): Io {
  const readStdin = readStdinOnce();
  return {
    env: process.env,
    out: (t) => process.stdout.write(t.endsWith("\n") ? t : t + "\n"),
    err: (t) => process.stderr.write(t.endsWith("\n") ? t : t + "\n"),
    readStdin,
    prompt: stdinPrompter(readStdin),
    exit: (code) => process.exit(code),
  };
}

function hookBinding(argv: string[]): string | undefined {
  try {
    return parseArgs(argv, { values: ["as"] }).flags.as;
  } catch {
    return undefined;
  }
}

/** `--as X` (or `--as=X`) given before the command moves after it, where every command parses it. */
export function hoistAs(argv: string[]): string[] {
  const out = [...argv];
  const moved: string[] = [];
  while (out.length) {
    if (out[0] === "--as" && out.length >= 2) moved.push("--as", ...out.splice(0, 2).slice(1));
    else if (out[0].startsWith("--as=")) moved.push(out.splice(0, 1)[0]);
    else break;
  }
  if (!moved.length || !out.length) return argv;
  const [cmd, ...rest] = out;
  // Hook arguments are `hook <event> [--as x]`: keep the event first.
  if (cmd === "hook" && rest.length) return [cmd, rest[0], ...moved, ...rest.slice(1)];
  return [cmd, ...moved, ...rest];
}

/** The usage lines for one command, from the full text. */
export function commandUsage(cmd: string): string | null {
  const lines = USAGE.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`  ${cmd} `) || l === `  ${cmd}`);
  if (start === -1) return null;
  const block = [lines[start]];
  for (let i = start + 1; i < lines.length && /^ {4,}/.test(lines[i]); i++) block.push(lines[i]);
  return `usage: mycobrain-memory ${block.map((l) => l.trim()).join("\n       ")}`;
}

export async function run(argvIn: string[], io: Io): Promise<number> {
  const argv = hoistAs(argvIn);
  const [cmd, ...rest] = argv;
  // `recall --help` and friends: the command's own lines, not an "unknown option".
  if (cmd && cmd !== "hook" && cmd !== "setup" && (rest.includes("--help") || rest.includes("-h"))) {
    const usage = commandUsage(cmd);
    if (usage) {
      io.out(usage);
      return EXIT.OK;
    }
  }
  if (cmd === "hook") {
    // Hooks never fail the agent: bad arguments included.
    const event = rest[0];
    const binding = hookBinding(rest.slice(1));
    if (event === "session-start") return hookSessionStart(io, binding);
    if (event === "prompt") return hookPrompt(io, binding);
    if (event === "session-end") return hookSessionEnd(io, binding);
    io.err(`mycobrain-memory: unknown hook ${JSON.stringify(event ?? "")}; expected session-start, prompt or session-end`);
    return EXIT.OK;
  }
  try {
    switch (cmd) {
      case "recall": return await cmdRecall(io, rest);
      case "write": return await cmdWrite(io, rest);
      case "dossier": return await cmdDossier(io, rest);
      case "history": return await cmdHistory(io, rest);
      case "health": return await cmdHealth(io, rest);
      case "outbox": return await cmdOutbox(io, rest);
      case "config": return await cmdConfig(io, rest);
      case "worker": return await cmdWorker(io, rest);
      case "dream": return await cmdDream(io, rest);
      case "review": return await cmdReview(io, rest);
      case "backup": return await cmdBackup(io, rest);
      case "service": return await cmdService(io, rest, scriptPath());
      case "init": return await cmdInit(io, rest);
      case "setup": {
        const { realDeps, runMemorySetup } = await import("./setup/setup.js");
        return await runMemorySetup(await realDeps(io), rest);
      }
      case "template": return await cmdTemplate(io, rest);
      case "house": return await cmdHouse(io, rest);
      case "entity": return await cmdEntity(io, rest);
      case "binding": return await cmdBinding(io, rest);
      case "hooks":
        if (rest[0] === "print") return hooksPrint(io, rest.slice(1));
        throw new UsageError("hooks needs: print --runtime claude-code|codex");
      case undefined: case "-h": case "--help": case "help":
        io.out(USAGE);
        return cmd ? EXIT.OK : EXIT.USAGE;
      default:
        throw new UsageError(`unknown command ${cmd}`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`mycobrain-memory: ${err.message}`);
      return EXIT.USAGE;
    }
    if (err instanceof TemplateError) {
      io.err(`mycobrain-memory: ${err.message}`);
      return EXIT.FAIL;
    }
    if (err instanceof MemoryUnavailable || err instanceof ConfigError) {
      io.err(`Memory unavailable: ${err.message}`);
      return EXIT.FAIL;
    }
    // The store's own first line, redacted: a connection error can carry the URL.
    io.err(`Memory unavailable: ${redactError(err)}. Run \`mycobrain-memory health\`.`);
    return EXIT.FAIL;
  }
}

/** This file, resolved through any npm bin symlink: what a service runs. */
export function scriptPath(): string {
  const here = fileURLToPath(import.meta.url);
  try {
    return fs.realpathSync(here);
  } catch {
    return here;
  }
}

function isMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  // exitCode, not exit(): on macOS a pipe write is asynchronous, and exiting
  // at once can cut off what an agent was about to read. The unref'd timer only
  // matters if a stray handle would otherwise keep a hook alive.
  const finish = (code: number) => {
    process.exitCode = code;
    setTimeout(() => process.exit(code), 2000).unref();
  };
  run(process.argv.slice(2), processIo()).then(finish, () => finish(process.argv[2] === "hook" ? 0 : 1));
}
