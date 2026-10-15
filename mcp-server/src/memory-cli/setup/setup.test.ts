/**
 * `mycobrain-setup memory`, with every machine boundary faked: a temporary
 * HOME, no Docker, no Ollama, no claude CLI, no service manager, no database.
 * Nothing here reads process.env or touches the real ~/.claude, ~/.codex,
 * ~/.cursor, LaunchAgents or systemd.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Env } from "../config.js";
import type { Io } from "../context.js";
import { removeCodexBlock, upsertCodexBlock } from "../../install.js";
import { readPortableMemoryConfig } from "../../portable-memory-db.js";
import { chooseDatabase, describeCloud, DbStop, scanLocal, type DbDeps, type PgProbe } from "./database.js";
import { memoryDoctor, wiredEvents } from "./doctor.js";
import { detectRuntimes, harvestProvider, runMemorySetup, serviceSummary, type SetupDeps } from "./setup.js";
import {
  applyChanges, applyUninstall, backupFile, backupTarget, enableCodexHooks, featureState, lineDiff, loadManifest, mergeHooks, planUninstall,
  planWiring, readFileOrNull, recordEntries, recordOriginals, redactLine, removeHooks, restoreCodexHooks, saveManifest, settleBackups, type WiringInputs,
} from "./wiring.js";
import { loginName } from "../admin.js";

// ── helpers ───────────────────────────────────────────────────────────────

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-setup-test-"));
}

function envFor(home: string, extra: Env = {}): Env & { HOME: string } {
  return { HOME: home, MYCOBRAIN_MEMORY_CONFIG: path.join(home, ".config", "mycobrain", "memory.json"), MYCOBRAIN_STATE_DIR: path.join(home, "state"), ...extra };
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function inputs(home: string, runtimes: string[], extra: Partial<WiringInputs> = {}): WiringInputs {
  const cred = path.join(home, ".config", "mycobrain", "credentials");
  return {
    home, platform: "darwin", runtimes, hooks: true, mcp: true,
    hookCommand: "mycobrain-memory",
    mcpServer: { command: "npx", args: ["-y", "@mycobrain/mcp-server"] },
    serviceUrlFile: path.join(cred, "memory-service.url"),
    credentialFile: (r) => path.join(cred, `${r}.credential`),
    claudeCli: false,
    ...extra,
  };
}

const NOW = new Date("2026-10-14T18:30:00.123Z");
const noRun = () => ({ status: 1, stdout: "", stderr: "not available" });

/** Existing user configs with unrelated entries that must survive. */
function seedExisting(home: string): Record<string, string> {
  const files: Record<string, string> = {
    [path.join(home, ".claude", "settings.json")]: JSON.stringify({
      model: "opus",
      permissions: { allow: ["Bash(ls:*)"] },
      hooks: {
        SessionStart: [{ hooks: [{ type: "command", command: "echo hello", timeout: 3 }] }],
        PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }],
      },
    }, null, 2) + "\n",
    [path.join(home, ".claude.json")]: JSON.stringify({
      numStartups: 4,
      mcpServers: { other: { command: "other-mcp", env: { OTHER_API_KEY: "sk-other-secret-value" } } },
    }, null, 2) + "\n",
    [path.join(home, ".cursor", "mcp.json")]: JSON.stringify({ mcpServers: { github: { command: "gh-mcp" } } }, null, 2) + "\n",
    [path.join(home, ".codex", "config.toml")]: 'model = "o4"\n\n[mcp_servers.other]\ncommand = "other"\n\n[mcp_servers.other.env]\nTOKEN = "keep-me"\n',
    [path.join(home, ".codex", "hooks.json")]: JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify.sh" }] }] } }, null, 2) + "\n",
  };
  for (const [f, t] of Object.entries(files)) write(f, t);
  return files;
}

function snapshot(files: string[]): Record<string, string | null> {
  return Object.fromEntries(files.map((f) => [f, readFileOrNull(f)]));
}

// ── wiring: merging ───────────────────────────────────────────────────────

describe("wiring: merge without clobbering", () => {
  it("adds Claude Code's three hooks next to unrelated ones and keeps every other key", () => {
    const before = JSON.stringify({ model: "opus", hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } });
    const r = mergeHooks(before, "claude-code", "mycobrain-memory");
    const doc = JSON.parse(r.text);
    expect(doc.model).toBe("opus");
    expect(doc.hooks.SessionStart).toHaveLength(2);
    expect(doc.hooks.SessionStart[0].hooks[0].command).toBe("echo hi");
    expect(doc.hooks.SessionStart[1].hooks[0].command).toBe("mycobrain-memory hook session-start --as claude-code");
    expect(doc.hooks.UserPromptSubmit[0].hooks[0].command).toBe("mycobrain-memory hook prompt --as claude-code");
    expect(doc.hooks.SessionEnd[0].hooks[0].command).toBe("mycobrain-memory hook session-end --as claude-code");
    expect(r.commands).toHaveLength(3);
  });

  it("never duplicates a hook, and moves an older path to the new one in place", () => {
    const once = mergeHooks(null, "codex", "mycobrain-memory").text;
    const twice = mergeHooks(once, "codex", "mycobrain-memory");
    expect(twice.changed).toBe(false);
    expect(twice.text).toBe(once);
    const moved = JSON.parse(mergeHooks(once, "codex", "/usr/bin/node /opt/x/dist/memory-cli/main.js").text);
    expect(moved.hooks.SessionStart).toHaveLength(1);
    expect(moved.hooks.SessionStart[0].hooks[0].command).toBe("/usr/bin/node /opt/x/dist/memory-cli/main.js hook session-start --as codex");
    expect(moved.hooks.SessionStart[0].matcher).toBe("startup|resume|compact");
  });

  it("removeHooks takes only the named commands and tidies empty events", () => {
    const base = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: "command", command: "echo hi" }] }] } }, null, 2) + "\n";
    const merged = mergeHooks(base, "claude-code", "mycobrain-memory");
    const removed = removeHooks(merged.text, merged.commands);
    expect(removed.text).toBe(base);
    expect(removeHooks(base, merged.commands).changed).toBe(false);
  });

  it("refuses a settings file that is not JSON instead of overwriting it", () => {
    expect(() => mergeHooks("{ nope", "claude-code", "mycobrain-memory", "/x/settings.json")).toThrow(/not valid JSON/);
  });

  it("turns Codex hooks on and back off exactly as found", () => {
    const cases: Array<[string | null, string]> = [
      [null, "absent-file"],
      ['model = "o4"\n', "absent-table"],
      ['[features]\nweb_search = true\n', "absent-key"],
      ['[features]\nhooks = false\n\n[other]\nx = 1\n', "false"],
      ['[features]\nhooks = true\n', "true"],
    ];
    for (const [text, state] of cases) {
      expect(featureState(text)).toBe(state);
      const on = enableCodexHooks(text);
      expect(featureState(on.text)).toBe("true");
      const off = restoreCodexHooks(on.text, on.previous);
      expect(off.text ?? "").toBe(text ?? "");
    }
    expect(featureState("features = { hooks = true }\n")).toBe("unmanaged");
  });

  it("Codex MCP block: upsert replaces, remove restores the file", () => {
    const base = 'model = "o4"\n\n[mcp_servers.other]\ncommand = "other"\n';
    const entry = { command: "npx", args: ["-y", "@mycobrain/mcp-server"], env: { MEMORY_GATEWAY_AUDIENCE: "mcp.codex" } };
    const up = upsertCodexBlock(base, entry, "myco-memory");
    expect(up.text).toContain("[mcp_servers.myco-memory.env]");
    expect(up.text).toContain('[mcp_servers.other]\ncommand = "other"');
    expect(upsertCodexBlock(up.text, entry, "myco-memory").changed).toBe(false);
    expect(removeCodexBlock(up.text, "myco-memory").text).toBe(base);
  });
});

// ── wiring: plan, apply, re-run, uninstall ───────────────────────────────

describe("wiring: every runtime, end to end on a temporary HOME", () => {
  const all = ["claude-code", "codex", "cursor", "claude-desktop", "windsurf"];

  it("dry run: planning writes nothing", () => {
    const home = tempHome();
    const files = seedExisting(home);
    const before = snapshot(Object.keys(files));
    const changes = planWiring(inputs(home, all));
    expect(changes.length).toBeGreaterThan(0);
    expect(snapshot(Object.keys(files))).toEqual(before);
    expect(fs.existsSync(path.join(home, ".codeium"))).toBe(false);
  });

  it("applies, keeps unrelated entries, backs up, is idempotent, and uninstall restores", () => {
    const home = tempHome();
    const files = seedExisting(home);
    const desktop = path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    const windsurf = path.join(home, ".codeium", "windsurf", "mcp_config.json");
    const tracked = [...Object.keys(files), desktop, windsurf];
    const original = snapshot(tracked);
    const w = inputs(home, all);
    const changes = planWiring(w);
    const res = applyChanges(changes, NOW, noRun);

    // Backups of every file that existed, owner-only, holding the original text.
    expect(res.backups).toHaveLength(Object.keys(files).length);
    for (const b of res.backups) {
      expect(b).toMatch(/\.mycobrain-backup-20261014-183000123Z$/);
      expect(fs.statSync(b).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(b, "utf8")).toBe(original[b.replace(/\.mycobrain-backup-.*$/, "")]);
    }

    const settings = JSON.parse(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8"));
    expect(settings.model).toBe("opus");
    expect(settings.permissions.allow).toEqual(["Bash(ls:*)"]);
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe("guard.sh");
    expect(settings.hooks.SessionStart.map((g: { hooks: Array<{ command: string }> }) => g.hooks[0].command))
      .toEqual(["echo hello", "mycobrain-memory hook session-start --as claude-code"]);

    const claudeJson = JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8"));
    expect(claudeJson.numStartups).toBe(4);
    expect(claudeJson.mcpServers.other.env.OTHER_API_KEY).toBe("sk-other-secret-value");
    expect(claudeJson.mcpServers["myco-memory"].env).toEqual({
      MEMORY_DATABASE_URL_FILE: w.serviceUrlFile,
      MEMORY_GATEWAY_CREDENTIAL_FILE: w.credentialFile("claude-code"),
      MEMORY_GATEWAY_AUDIENCE: "mcp.claude-code",
    });
    const cursor = JSON.parse(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8"));
    expect(Object.keys(cursor.mcpServers)).toEqual(["github", "myco-memory"]);
    expect(cursor.mcpServers["myco-memory"].env.MEMORY_GATEWAY_AUDIENCE).toBe("mcp.cursor");
    expect(JSON.parse(fs.readFileSync(desktop, "utf8")).mcpServers["myco-memory"].env.MEMORY_GATEWAY_AUDIENCE).toBe("mcp.claude-desktop");
    expect(JSON.parse(fs.readFileSync(windsurf, "utf8")).mcpServers["myco-memory"].env.MEMORY_GATEWAY_AUDIENCE).toBe("mcp.windsurf");

    const toml = fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('TOKEN = "keep-me"');
    expect(toml).toContain("[features]\nhooks = true");
    expect(toml).toContain('MEMORY_GATEWAY_AUDIENCE = "mcp.codex"');
    const codexHooks = JSON.parse(fs.readFileSync(path.join(home, ".codex", "hooks.json"), "utf8"));
    expect(codexHooks.hooks.Stop[0].hooks[0].command).toBe("notify.sh");
    expect(codexHooks.hooks.UserPromptSubmit[0].hooks[0].command).toBe("mycobrain-memory hook prompt --as codex");

    // No secret anywhere in what setup wrote: file paths and audiences only.
    for (const f of tracked) {
      const text = fs.readFileSync(f, "utf8");
      expect(text).not.toMatch(/postgres(ql)?:\/\//);
    }

    // Re-run: nothing left to change.
    expect(planWiring(w)).toEqual([]);

    // Manifest, then uninstall: every file back to what it was; created files gone.
    const cfgDir = path.join(home, ".config", "mycobrain");
    saveManifest(cfgDir, recordEntries(loadManifest(cfgDir), changes.map((c) => c.entry), NOW));
    expect(fs.statSync(path.join(cfgDir, "setup-manifest.json")).mode & 0o777).toBe(0o600);
    const undo = planUninstall(loadManifest(cfgDir));
    const undone = applyUninstall(undo, NOW, noRun);
    expect(undone.backups.length).toBeGreaterThan(0);
    expect(snapshot(tracked)).toEqual(original);
  });

  it("uninstall puts hand-formatted JSON back byte for byte (Claude settings, ~/.claude.json, Cursor, Windsurf, Desktop, Codex)", () => {
    const home = tempHome();
    const desktop = path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    const handFormatted: Record<string, string> = {
      // four spaces, no final newline, keys in the user's order
      [path.join(home, ".claude", "settings.json")]: '{\n    "permissions": { "allow": [ "Bash(ls:*)" ] },\n    "model": "opus",\n    "hooks": {\n        "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ]\n    }\n}',
      // tabs and CRLF
      [path.join(home, ".cursor", "mcp.json")]: '{\r\n\t"mcpServers": {\r\n\t\t"github": {\r\n\t\t\t"command": "gh-mcp"\r\n\t\t}\r\n\t}\r\n}\r\n',
      // one line
      [path.join(home, ".codeium", "windsurf", "mcp_config.json")]: '{"mcpServers":{"docs":{"command":"docs-mcp","args":["--quiet"]}}}',
      // two spaces but an unusual key order and a blank line at the end
      [desktop]: '{\n  "mcpServers": {\n    "files": { "command": "fs-mcp" }\n  },\n  "globalShortcut": "Alt+Space"\n}\n\n',
      [path.join(home, ".claude.json")]: '{ "numStartups": 4, "mcpServers": {} }\n',
      [path.join(home, ".codex", "hooks.json")]: '{\n   "hooks": {\n      "Stop": []\n   }\n}\n',
      [path.join(home, ".codex", "config.toml")]: 'model = "o4"\n',
    };
    for (const [f, t] of Object.entries(handFormatted)) write(f, t);
    const tracked = Object.keys(handFormatted);
    const original = snapshot(tracked);
    const w = inputs(home, all);
    const changes = planWiring(w);
    const res = applyChanges(changes, NOW, noRun);

    // Install keeps each file's own layout too: indentation, line endings, final newline.
    const settingsText = fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8");
    expect(settingsText).toMatch(/^\{\n    "permissions"/);
    expect(settingsText.endsWith("}")).toBe(true);
    expect(fs.readFileSync(path.join(home, ".cursor", "mcp.json"), "utf8")).toMatch(/^\{\r\n\t"mcpServers"/);
    expect(fs.readFileSync(path.join(home, ".codeium", "windsurf", "mcp_config.json"), "utf8")).not.toContain("\n");

    const cfgDir = path.join(home, ".config", "mycobrain");
    saveManifest(cfgDir, recordOriginals(recordEntries(loadManifest(cfgDir), changes.map((c) => c.entry), NOW), res.originals));
    const undone = applyUninstall(planUninstall(loadManifest(cfgDir)), NOW, noRun);
    expect(snapshot(tracked)).toEqual(original);
    // Restored files need no backup of their own, and their install backup is now redundant.
    for (const f of tracked.filter((t) => t.endsWith(".json"))) {
      expect(fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(path.basename(f) + ".mycobrain-backup-"))).toEqual([]);
    }
    expect(undone.notes.filter((n) => n.startsWith("restored "))).toHaveLength(6);
  });

  it("install keeps compact JSON compact: untouched values keep their bytes, so the diff shows only additions", () => {
    const home = tempHome();
    const settings = path.join(home, ".claude", "settings.json");
    const settingsText = '{\n  "permissions": { "allow": [ "Bash(ls:*)", "Read" ] },\n  "model": "opus",\n  "hooks": {\n    "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ]\n  }\n}\n';
    write(settings, settingsText);
    const claudeJson = path.join(home, ".claude.json");
    write(claudeJson, '{ "numStartups": 4, "tipsHistory": { "a": 1 }, "mcpServers": {} }\n');
    const cursor = path.join(home, ".cursor", "mcp.json");
    write(cursor, '{"mcpServers":{"github":{"command":"gh-mcp","args":["--quiet"]}}}');
    const changes = planWiring(inputs(home, ["claude-code", "cursor"]));
    applyChanges(changes, NOW, noRun);

    const after = fs.readFileSync(settings, "utf8");
    // Every original line is still there, at most with a comma added after it.
    const lines = after.split("\n");
    for (const l of settingsText.split("\n")) expect(lines.some((n) => n === l || n === l + ",")).toBe(true);
    expect(after).toContain('  "permissions": { "allow": [ "Bash(ls:*)", "Read" ] },\n');
    expect(after).toContain('    "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ],\n');
    expect(after).toMatch(/\n    "SessionStart": \[\n      \{\n        "hooks": \[/); // new entries in the file's own indent
    const removed = lineDiff(settingsText, after).filter((l) => l.startsWith("- "));
    expect(removed).toEqual([`-     "Stop": [ { "hooks": [ { "type": "command", "command": "say done" } ] } ]`]);

    // A one-line file stays one line, spaced the way it was.
    const cj = fs.readFileSync(claudeJson, "utf8");
    expect(cj.trimEnd()).not.toContain("\n");
    expect(cj).toMatch(/^\{ "numStartups": 4, "tipsHistory": \{ "a": 1 \}, "mcpServers": \{ "myco-memory": \{ "/);
    const cu = fs.readFileSync(cursor, "utf8");
    expect(cu).toMatch(/^\{"mcpServers":\{"github":\{"command":"gh-mcp","args":\["--quiet"\]\},"myco-memory":\{"/);
  });

  it("uninstall after the user changed a file removes only setup's entries and keeps the user's layout", () => {
    const home = tempHome();
    const settings = path.join(home, ".claude", "settings.json");
    write(settings, '{\n    "model": "opus"\n}');
    const w = inputs(home, ["claude-code"]);
    const changes = planWiring(w);
    const res = applyChanges(changes, NOW, noRun);
    const cfgDir = path.join(home, ".config", "mycobrain");
    saveManifest(cfgDir, recordOriginals(recordEntries(loadManifest(cfgDir), changes.map((c) => c.entry), NOW), res.originals));
    // The user adds a setting of their own after install.
    const edited = JSON.parse(fs.readFileSync(settings, "utf8"));
    edited.theme = "dark";
    fs.writeFileSync(settings, JSON.stringify(edited, null, 4));
    applyUninstall(planUninstall(loadManifest(cfgDir)), NOW, noRun);
    expect(fs.readFileSync(settings, "utf8")).toBe('{\n    "model": "opus",\n    "theme": "dark"\n}');
    // Not restored verbatim, so the install backup stays.
    expect(fs.readdirSync(path.dirname(settings)).some((n) => n.startsWith("settings.json.mycobrain-backup-"))).toBe(true);
  });

  it("uninstall removes every backup of a file restored exactly, including TOML and files setup created, and keeps the rest", () => {
    const home = tempHome();
    const toml = path.join(home, ".codex", "config.toml");
    const settings = path.join(home, ".claude", "settings.json");
    write(toml, 'model = "o4"\n');
    write(settings, '{\n    "model": "opus"\n}');
    const hooksJson = path.join(home, ".codex", "hooks.json"); // setup creates it
    const w = inputs(home, ["claude-code", "codex"]);
    const changes = planWiring(w);
    const res = applyChanges(changes, NOW, noRun);
    const cfgDir = path.join(home, ".config", "mycobrain");
    let m = recordOriginals(recordEntries(loadManifest(cfgDir), changes.map((c) => c.entry), NOW), res.originals);
    // A later setup run backed up the files it had already edited, hooks.json included.
    const later = new Date(NOW.getTime() + 60_000);
    const again = [backupFile(toml, later), backupFile(hooksJson, later), backupFile(settings, later)].filter((b): b is string => Boolean(b));
    m = { ...m, backups: [...res.backups, ...again] };
    saveManifest(cfgDir, m);
    // The user changes settings.json after install.
    const edited = JSON.parse(fs.readFileSync(settings, "utf8"));
    edited.theme = "dark";
    fs.writeFileSync(settings, JSON.stringify(edited, null, 4));

    const undone = applyUninstall(planUninstall(loadManifest(cfgDir)), NOW, noRun);
    expect(fs.readFileSync(toml, "utf8")).toBe('model = "o4"\n');
    expect(fs.existsSync(hooksJson)).toBe(false);
    const settled = settleBackups(loadManifest(cfgDir), [...(m.backups ?? []), ...undone.backups]);
    const left = (f: string) => fs.readdirSync(path.dirname(f)).filter((n) => n.startsWith(path.basename(f) + ".mycobrain-backup-"));
    expect(left(toml)).toEqual([]);
    expect(left(hooksJson)).toEqual([]);
    expect(settled.removed.length).toBeGreaterThanOrEqual(3);
    // settings.json differs from before setup: every backup of it stays, and is named.
    expect(left(settings).length).toBeGreaterThan(0);
    expect(settled.kept.map((b) => path.basename(b)).sort()).toEqual(left(settings).sort());
    expect(backupTarget(settled.kept[0])).toBe(settings);
  });

  it("with the claude CLI, Claude Code's MCP server goes through `claude mcp add-json`", () => {
    const home = tempHome();
    seedExisting(home);
    const calls: string[][] = [];
    const run = (cmd: string, args: string[]) => { calls.push([cmd, ...args]); return { status: 0, stdout: "", stderr: "" }; };
    const changes = planWiring(inputs(home, ["claude-code"], { claudeCli: true }));
    const before = fs.readFileSync(path.join(home, ".claude.json"), "utf8");
    applyChanges(changes, NOW, run);
    expect(calls).toHaveLength(1);
    expect(calls[0].slice(0, 6)).toEqual(["claude", "mcp", "add-json", "--scope", "user", "myco-memory"]);
    const payload = JSON.parse(calls[0][6]);
    expect(payload.env.MEMORY_GATEWAY_AUDIENCE).toBe("mcp.claude-code");
    expect(JSON.stringify(payload)).not.toMatch(/postgres/);
    // The CLI owns ~/.claude.json: setup did not edit it, only backed it up.
    expect(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).toBe(before);
  });

  it("the summary diff masks other tools' secrets", () => {
    expect(redactLine('      "OTHER_API_KEY": "sk-other-secret-value"')).toBe('      "OTHER_API_KEY": "***"');
    expect(redactLine('DATABASE_URL = "postgresql://u:pw@h/db"')).toBe('DATABASE_URL = "***"');
    expect(redactLine('  "MEMORY_GATEWAY_CREDENTIAL_FILE": "/h/c.credential",')).toContain("/h/c.credential");
    const diff = lineDiff('{\n  "a": 1\n}\n', '{\n  "a": 1,\n  "TOKEN": "abc"\n}\n').join("\n");
    expect(diff).toContain('+   "TOKEN": "***"');
  });
});

// ── database ──────────────────────────────────────────────────────────────

interface FakeMachine extends DbDeps {
  calls: string[][];
  probes: string[];
}

function machine(opts: {
  pg?: Record<string, PgProbe>;
  docker?: "none" | "stopped-daemon" | "running";
  container?: { state: string; port: number } | null;
  bins?: string[];
  /** Simulate the claude CLI writing ~/.claude.json under this HOME. */
  home?: string;
}): FakeMachine {
  const calls: string[][] = [];
  const probes: string[] = [];
  let started = opts.container?.state === "running";
  const bins = new Set(opts.bins ?? []);
  if (opts.docker && opts.docker !== "none") bins.add("docker");
  return {
    calls, probes,
    which: (cmd) => (bins.has(cmd) ? `/usr/local/bin/${cmd}` : null),
    run: (cmd, args) => {
      calls.push([cmd, ...args]);
      if (cmd === "claude" && opts.home) {
        const file = path.join(opts.home, ".claude.json");
        const doc = JSON.parse(readFileOrNull(file) ?? "{}");
        doc.mcpServers ??= {};
        if (args[1] === "add-json") doc.mcpServers[args[4]] = JSON.parse(args[5]);
        if (args[1] === "remove") delete doc.mcpServers[args[4]];
        fs.writeFileSync(file, JSON.stringify(doc, null, 2) + "\n");
      }
      if (cmd !== "docker") return { status: 0, stdout: "", stderr: "" };
      if (args[0] === "info") return opts.docker === "running" ? { status: 0, stdout: "27.0", stderr: "" } : { status: 1, stdout: "", stderr: "Cannot connect" };
      if (args[0] === "ps") return { status: 0, stdout: opts.container ? `${opts.container.state}\n` : "", stderr: "" };
      if (args[0] === "port") return { status: 0, stdout: opts.container ? `127.0.0.1:${opts.container.port}\n` : "", stderr: "" };
      if (args[0] === "run" || args[0] === "start") started = true;
      return { status: 0, stdout: "abc123\n", stderr: "" };
    },
    probePostgres: async (url) => {
      probes.push(url);
      const u = new URL(url);
      if (started && u.username === "postgres" && u.password) return { reachable: true, superuser: true, pgvector: true, pgcrypto: true, version: "17.6" };
      return opts.pg?.[`${u.username}@${u.port}`] ?? { reachable: false, error: "ECONNREFUSED" };
    },
    portFree: async (port) => port !== 55400,
    sleep: async () => undefined,
    osUser: () => "rosa",
  };
}

function dbOpts(home: string, extra: Record<string, unknown> = {}) {
  const said: string[] = [];
  return {
    said,
    opts: {
      mode: "local" as const, databaseName: "mycobrain_memory", configDir: path.join(home, ".config", "mycobrain"),
      platform: "darwin" as NodeJS.Platform, env: envFor(home), dryRun: false, read: readFileOrNull,
      say: (l: string) => { said.push(l); }, confirm: async () => true, ...extra,
    },
  };
}

describe("database: a hosted connection given as env:NAME", () => {
  const URL_ = "postgresql://lark_admin:s3cret-pw@db.example.test:5432/postgres";

  it("is copied to a 0600 file and referenced as file:, so a new terminal's admin commands work", async () => {
    const home = tempHome();
    const { opts, said } = dbOpts(home, { mode: "url", databaseUrlRef: "env:MYCOBRAIN_DATABASE_URL", env: envFor(home, { MYCOBRAIN_DATABASE_URL: URL_ }) });
    const choice = await chooseDatabase(machine({}), opts);
    const file = path.join(home, ".config", "mycobrain", "credentials", "database-admin.url");
    expect(choice?.databaseUrlRef).toBe(`file:${file}`);
    expect(fs.readFileSync(file, "utf8").trim()).toBe(URL_);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(said.join("\n")).toContain(`Saved $MYCOBRAIN_DATABASE_URL to ${file} (0600)`);
    expect(said.join("\n")).not.toContain("s3cret-pw");
  });

  it("keeps the env: reference when declined (and says what to export), or on a dry run", async () => {
    const home = tempHome();
    const declined = dbOpts(home, { mode: "url", databaseUrlRef: "env:MYCOBRAIN_DATABASE_URL", env: envFor(home, { MYCOBRAIN_DATABASE_URL: URL_ }), confirm: async () => false });
    expect((await chooseDatabase(machine({}), declined.opts))?.databaseUrlRef).toBe("env:MYCOBRAIN_DATABASE_URL");
    expect(declined.said.join("\n")).toContain("Export MYCOBRAIN_DATABASE_URL in every shell");
    const dry = dbOpts(home, { mode: "url", databaseUrlRef: "env:MYCOBRAIN_DATABASE_URL", env: envFor(home, { MYCOBRAIN_DATABASE_URL: URL_ }), dryRun: true });
    expect((await chooseDatabase(machine({}), dry.opts))?.databaseUrlRef).toBe("env:MYCOBRAIN_DATABASE_URL");
    expect(fs.existsSync(path.join(home, ".config", "mycobrain", "credentials", "database-admin.url"))).toBe(false);
    const fileRef = dbOpts(home, { mode: "url", databaseUrlRef: "file:/somewhere/url", env: envFor(home, {}) });
    fs.mkdirSync(path.join(home, "somewhere"), { recursive: true });
    fs.writeFileSync(path.join(home, "somewhere", "url"), URL_);
    fileRef.opts.databaseUrlRef = `file:${path.join(home, "somewhere", "url")}`;
    expect((await chooseDatabase(machine({}), fileRef.opts))?.databaseUrlRef).toBe(`file:${path.join(home, "somewhere", "url")}`);
  });
});

describe("database: local detection with injected probes", () => {
  it("uses a Homebrew-style server that lets the OS user in as superuser with pgvector", async () => {
    const home = tempHome();
    const m = machine({ pg: { "rosa@5432": { reachable: true, superuser: true, pgvector: true, pgcrypto: true, version: "17.6" } } });
    const { opts, said } = dbOpts(home);
    const choice = await chooseDatabase(m, opts);
    expect(choice?.kind).toBe("local-existing");
    expect(said.join("\n")).toContain("Found Postgres 17.6 on 127.0.0.1:5432 (superuser rosa, pgvector available)");
    const adminFile = path.join(home, ".config", "mycobrain", "credentials", "memory-admin.url");
    expect(choice?.databaseUrlRef).toBe(`file:${adminFile}`);
    expect(fs.readFileSync(adminFile, "utf8").trim()).toBe("postgresql://rosa@127.0.0.1:5432/mycobrain_memory");
    expect(fs.statSync(adminFile).mode & 0o777).toBe(0o600);
    expect(m.calls).toEqual([]);
  });

  it("never probes the excluded port, even when asked", async () => {
    const m = machine({});
    await scanLocal(m, [54331, 5432]);
    expect(m.probes.some((u) => u.includes(":54331"))).toBe(false);
  });

  it("starts pgvector/pgvector:pg17 in Docker with a named volume, a free port and a 0600 password file", async () => {
    const home = tempHome();
    const m = machine({ docker: "running" });
    const { opts, said } = dbOpts(home);
    const choice = await chooseDatabase(m, opts);
    expect(choice?.kind).toBe("local-docker");
    const run = m.calls.find((c) => c[1] === "run") as string[];
    expect(run).toEqual(["docker", "run", "-d", "--name", "mycobrain-memory-pg", "--restart", "unless-stopped",
      "-p", "127.0.0.1:55401:5432", "-v", "mycobrain-memory-pgdata:/var/lib/postgresql/data",
      "--env-file", path.join(home, ".config", "mycobrain", "credentials", "local-postgres.env"), "pgvector/pgvector:pg17"]);
    const envFile = path.join(home, ".config", "mycobrain", "credentials", "local-postgres.env");
    expect(fs.statSync(envFile).mode & 0o777).toBe(0o600);
    const password = /POSTGRES_PASSWORD=(.+)/.exec(fs.readFileSync(envFile, "utf8"))?.[1] as string;
    expect(password.length).toBeGreaterThan(20);
    expect(run.join(" ")).not.toContain(password);
    expect(said.join("\n")).not.toContain(password);
    expect(choice?.local).toEqual({ kind: "docker", container: "mycobrain-memory-pg", volume: "mycobrain-memory-pgdata", port: 55401, image: "pgvector/pgvector:pg17" });
  });

  it("dry run: describes the container and starts nothing", async () => {
    const home = tempHome();
    const m = machine({ docker: "running" });
    const { opts } = dbOpts(home, { dryRun: true });
    const choice = await chooseDatabase(m, opts);
    expect(choice?.skipInit).toBe(true);
    expect(m.calls.some((c) => c[1] === "run")).toBe(false);
    expect(fs.existsSync(path.join(home, ".config"))).toBe(false);
  });

  it("no Postgres and no Docker: exact install commands and a clean stop", async () => {
    const home = tempHome();
    const { opts } = dbOpts(home);
    const err = await chooseDatabase(machine({}), opts).catch((e) => e);
    expect(err).toBeInstanceOf(DbStop);
    expect((err as DbStop).lines.join("\n")).toContain("brew install postgresql@17 pgvector");
    const linux = await chooseDatabase(machine({}), { ...opts, platform: "linux" }).catch((e) => e);
    expect((linux as DbStop).lines.join("\n")).toContain("apt install -y postgresql-17 postgresql-17-pgvector");
    expect(fs.existsSync(path.join(home, ".config"))).toBe(false);
  });

  it("a server without pgvector and no Docker: how to add pgvector", async () => {
    const home = tempHome();
    const m = machine({ pg: { "rosa@5432": { reachable: true, superuser: true, pgvector: false, pgcrypto: true, version: "16.4" } }, docker: "stopped-daemon" });
    const { opts, said } = dbOpts(home);
    const err = await chooseDatabase(m, opts).catch((e) => e);
    expect((err as DbStop).lines.join("\n")).toContain("brew install pgvector");
    expect(said.join("\n")).toContain("daemon is not running");
  });
});

describe("database: hosted Postgres", () => {
  it("explains Supabase and refuses the transaction pooler", () => {
    // Built at run time so no URL with a password sits in the source.
    const pooled = (port: number) => {
      const u = new URL(`postgresql://aws-0-us-west-1.pooler.supabase.com:${port}/postgres`);
      u.username = "postgres.abcdefghijklmnop";
      u.password = "pw-secret";
      return u.toString();
    };
    const env = envFor(tempHome(), { SB: `${pooled(5432)}?sslmode=no-verify`, SBT: pooled(6543) });
    const info = describeCloud("env:SB", env);
    expect(info.supabase).toBe(true);
    const text = info.lines.join("\n");
    expect(text).toContain("Database > Extensions");
    expect(text).toContain("session pooler");
    expect(text).not.toContain("pw-secret");
    expect(() => describeCloud("env:SBT", env)).toThrow(/transaction pooler/);
  });

  it("pooled logins keep the project suffix; direct ones do not", () => {
    expect(loginName("postgresql://postgres.abcdefghij:x@aws-0-eu.pooler.supabase.com:5432/postgres", "postgres_service")).toBe("postgres_service.abcdefghij");
    expect(loginName("postgresql://postgres:x@db.abcdefghij.supabase.co:5432/postgres", "postgres_service")).toBe("postgres_service");
  });
});

// ── the MCP server reads secrets from files ──────────────────────────────

describe("MCP server: *_FILE references", () => {
  it("reads MEMORY_DATABASE_URL_FILE and MEMORY_GATEWAY_CREDENTIAL_FILE", () => {
    const home = tempHome();
    write(path.join(home, "url"), "postgresql://svc:pw@127.0.0.1:5432/memory\n");
    write(path.join(home, "cred"), "c".repeat(43) + "\n");
    const cfg = readPortableMemoryConfig({
      MEMORY_DATABASE_URL_FILE: path.join(home, "url"),
      MEMORY_GATEWAY_CREDENTIAL_FILE: path.join(home, "cred"),
      MEMORY_GATEWAY_AUDIENCE: "mcp.cursor",
    });
    expect(cfg?.connectionString).toBe("postgresql://svc:pw@127.0.0.1:5432/memory");
    expect(cfg?.credential).toBe("c".repeat(43));
    expect(cfg?.mode).toBe("separate-database");
  });
});

// ── the whole flow, faked ─────────────────────────────────────────────────

interface FlowIo extends Io { lines: string[]; errs: string[] }

function flowIo(env: Env, answers?: string[]): FlowIo {
  const lines: string[] = [];
  const errs: string[] = [];
  const queue = answers ? [...answers] : null;
  return {
    env, lines, errs,
    out: (t) => { lines.push(t); },
    err: (t) => { errs.push(t); },
    readStdin: async () => "",
    prompt: queue ? async () => queue.shift() ?? "" : undefined,
    fetchImpl: async () => { throw new Error("no Ollama in unit tests"); },
  };
}

function fakeDeps(io: FlowIo, m: FakeMachine, extra: Partial<SetupDeps> = {}): SetupDeps & { cliCalls: string[][]; services: string[]; pulls: string[] } {
  const cliCalls: string[][] = [];
  const services: string[] = [];
  const pulls: string[] = [];
  let n = 0;
  return {
    ...m,
    io,
    platform: "darwin",
    now: () => NOW,
    read: readFileOrNull,
    cliCalls, services, pulls,
    cli: async (argv, cio) => {
      cliCalls.push(argv);
      if (argv[0] === "init") {
        cio.out(argv.includes("--dry-run") ? "mycobrain-memory init (dry run: nothing is written)" : "mycobrain-memory init");
        return 0;
      }
      if (argv[0] === "health") { cio.out(JSON.stringify({ reachable: true, readable_assertions: 1, embedder: "unreachable" })); return 0; }
      if (argv[0] === "write") {
        n++;
        cio.out(JSON.stringify({ assertion_id: `0000000${n}-0000-4000-8000-000000000000`, created: true, outcome: "committed" }));
        return 0;
      }
      if (argv[0] === "recall") {
        cio.out(JSON.stringify({ mode: "lexical", results: [{ assertion_id: `0000000${n}-0000-4000-8000-000000000000` }] }));
        return 0;
      }
      return 1;
    },
    installService: async () => { services.push("install"); return 0; },
    uninstallService: async () => { services.push("uninstall"); return 0; },
    ollamaPull: (model) => { pulls.push(model); return 0; },
    commands: () => ({ hook: "mycobrain-memory", mcp: { command: "npx", args: ["-y", "@mycobrain/mcp-server"] }, onPath: true }),
    ...extra,
  };
}

const SCRIPTED = ["--yes", "--business", "Verdant Grove Landscape Architecture", "--owner", "rosa", "--owner-name", "Rosa",
  "--template", "architecture-firm"];

describe("the service choice, stated up front", () => {
  const args = (switches: string[]) => ({ args: { positionals: [], flags: {}, switches: new Set(switches), lists: {} }, yes: switches.includes("yes"), interactive: !switches.includes("yes") });
  it("--yes installs it, --no-service skips it, interactive asks", () => {
    expect(serviceSummary("darwin", args(["yes"]))).toMatch(/^installed as a launchd agent/);
    expect(serviceSummary("linux", args(["yes"]))).toMatch(/^installed as a systemd user service/);
    expect(serviceSummary("darwin", args(["yes", "no-service"]))).toMatch(/^not installed \(--no-service\)/);
    expect(serviceSummary("darwin", args([]))).toMatch(/^offered as a launchd agent .*asked first/);
  });
});

describe("mycobrain-setup memory: the whole flow with fakes", () => {
  it("scripted local install: Docker container, init in-process, wiring, worker, self-check", async () => {
    const home = tempHome();
    const env = envFor(home);
    const io = flowIo(env);
    const m = machine({ docker: "running", bins: ["claude"], home });
    const deps = fakeDeps(io, m);
    const code = await runMemorySetup(deps, [...SCRIPTED, "--runtimes", "claude-code,codex,cursor"]);
    const text = io.lines.join("\n");
    expect(io.errs.join("\n")).toBe("");
    expect(code).toBe(0);
    const init = deps.cliCalls.find((c) => c[0] === "init") as string[];
    expect(init).toContain("--superuser-url-ref");
    expect(init.join(" ")).toContain("--runtime claude-code,codex,cursor");
    expect(init.join(" ")).not.toMatch(/postgres(ql)?:\/\//);
    expect(text).toContain("Started mycobrain-memory-pg");
    expect(text).toContain("Harvest provider: claude-cli");
    expect(text).toContain("recall: ok");
    expect(text).toContain("What happens now:");
    // --yes installs the worker service, and says so before anything changes.
    expect(text).toContain("Worker:    installed as a launchd agent (~/Library/LaunchAgents/dev.mycobrain.memory-worker.plist); pass --no-service to skip");
    expect(text.indexOf("Worker:    installed")).toBeLessThan(text.indexOf("1/6"));
    expect(deps.services).toEqual(["install"]);
    // claude is on PATH: its MCP entry went through the CLI (faked), the hooks into settings.json.
    expect(m.calls.some((c) => c[0] === "claude" && c[1] === "mcp" && c[2] === "add-json")).toBe(true);
    expect(wiredEvents(fs.readFileSync(path.join(home, ".claude", "settings.json"), "utf8")).size).toBe(3);
    expect(featureState(fs.readFileSync(path.join(home, ".codex", "config.toml"), "utf8"))).toBe("true");
    // The self-check fact was superseded by its result, and that result is remembered for next time.
    const writes = deps.cliCalls.filter((c) => c[0] === "write");
    expect(writes).toHaveLength(2);
    expect(writes[1]).toContain("--supersedes");
    expect(loadManifest(path.join(home, ".config", "mycobrain")).selfCheckId).toBe("00000002-0000-4000-8000-000000000000");

    // Re-run: idempotent, and the next check supersedes the last one.
    const io2 = flowIo(env);
    const deps2 = fakeDeps(io2, machine({ docker: "running", bins: ["claude"], home, container: { state: "running", port: 55401 } }));
    expect(await runMemorySetup(deps2, [...SCRIPTED, "--runtimes", "claude-code,codex,cursor"])).toBe(0);
    expect(io2.lines.join("\n")).toContain("Using the local Postgres from the last setup");
    expect(io2.lines.join("\n")).toContain("Already wired");
    expect(deps2.cliCalls.find((c) => c[0] === "write")).toContain("00000002-0000-4000-8000-000000000000");

    // Uninstall: hooks, entries and service out; the data stays.
    const io3 = flowIo(env);
    const deps3 = fakeDeps(io3, machine({ bins: ["claude"], home }));
    expect(await runMemorySetup(deps3, ["--uninstall", "--yes"])).toBe(0);
    expect(deps3.services).toEqual(["uninstall"]);
    expect(wiredEvents(readFileOrNull(path.join(home, ".claude", "settings.json")))).toEqual(new Set());
    expect(fs.existsSync(path.join(home, ".codex", "config.toml"))).toBe(false);
    expect(fs.existsSync(path.join(home, ".cursor", "mcp.json"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(home, ".claude.json"), "utf8")).mcpServers).toEqual({});
    expect(io3.lines.join("\n")).toContain("docker rm -f mycobrain-memory-pg");
  });

  it("dry run: no container, no database, no file", async () => {
    const home = tempHome();
    const io = flowIo(envFor(home));
    const m = machine({ docker: "running" });
    const deps = fakeDeps(io, m);
    expect(await runMemorySetup(deps, [...SCRIPTED, "--runtimes", "claude-code,codex", "--dry-run"])).toBe(0);
    expect(m.calls.some((c) => c[1] === "run")).toBe(false);
    expect(deps.cliCalls).toEqual([]);
    expect(deps.services).toEqual([]);
    expect(fs.readdirSync(home)).toEqual([]);
    expect(io.lines.join("\n")).toContain("(dry run) nothing written");
  });

  it("no Postgres and no Docker: instructions, exit 1, nothing written", async () => {
    const home = tempHome();
    const io = flowIo(envFor(home));
    const deps = fakeDeps(io, machine({}));
    expect(await runMemorySetup(deps, [...SCRIPTED])).toBe(1);
    expect(io.errs.join("\n")).toContain("brew install postgresql@17 pgvector");
    expect(deps.cliCalls).toEqual([]);
    expect(fs.readdirSync(home)).toEqual([]);
  });

  it("Ollama running without the model: pulls it on yes; absent: explains the fallback", async () => {
    const home = tempHome();
    const io = flowIo(envFor(home));
    io.fetchImpl = async () => new Response(JSON.stringify({ models: [{ name: "llama3.2:3b" }] }), { status: 200 });
    const deps = fakeDeps(io, machine({ docker: "running", bins: ["ollama", "codex"] }));
    expect(await runMemorySetup(deps, [...SCRIPTED, "--runtimes", "codex", "--no-service"])).toBe(0);
    expect(deps.pulls).toEqual(["nomic-embed-text"]);
    expect(io.lines.join("\n")).toContain("Harvest provider: codex-cli");
    expect(deps.services).toEqual([]);

    const io2 = flowIo(envFor(tempHome()));
    const deps2 = fakeDeps(io2, machine({ docker: "running" }));
    expect(await runMemorySetup(deps2, [...SCRIPTED, "--runtimes", "cursor", "--no-service"])).toBe(0);
    const t = io2.lines.join("\n");
    expect(t).toContain("Ollama is not installed");
    expect(t).toContain("matches the words in your prompt");
    expect(t).toContain("Harvest provider: none");
    expect(deps2.pulls).toEqual([]);
  });

  it("interactive: asks, takes the defaults, and stops when the wiring is declined", async () => {
    const home = tempHome();
    // database, business, name, id, template, houses, runtimes, proceed, start container, write changes=no, pull?, service=no
    const io = flowIo(envFor(home), ["", "Harbor & Pine Creative", "Sam Lee", "", "", "juniper-bakery", "cursor", "", "", "n", "n"]);
    const deps = fakeDeps(io, machine({ docker: "running" }));
    expect(await runMemorySetup(deps, ["--no-ollama"])).toBe(0);
    const init = deps.cliCalls.find((c) => c[0] === "init") as string[];
    expect(init.join(" ")).toContain("--business Harbor & Pine Creative --owner sam --owner-name Sam Lee --template agency --house juniper-bakery --runtime cursor");
    expect(fs.existsSync(path.join(home, ".cursor", "mcp.json"))).toBe(false);
    expect(deps.services).toEqual([]);
  });

  it("refuses a connection string passed as a flag", async () => {
    const io = flowIo(envFor(tempHome()));
    const code = await runMemorySetup(fakeDeps(io, machine({})), [...SCRIPTED, "--database", "url", "--database-url-ref", "postgresql://u:p@h/db"]);
    expect(code).toBe(2);
    expect(io.errs.join("\n")).toContain("never a flag");
  });

  it("detects runtimes from the temporary HOME and PATH, and picks the harvest provider", () => {
    const home = tempHome();
    fs.mkdirSync(path.join(home, ".cursor"));
    fs.mkdirSync(path.join(home, ".codeium", "windsurf"), { recursive: true });
    expect(detectRuntimes({ which: (c) => (c === "claude" ? "/x/claude" : null), platform: "linux" }, envFor(home))).toEqual(["claude-code", "cursor", "windsurf"]);
    expect(harvestProvider({ which: () => null }).provider).toBe("none");
    expect(harvestProvider({ which: (c) => (c === "codex" ? "/x" : null) }).provider).toBe("codex-cli");
  });
});

// ── doctor ────────────────────────────────────────────────────────────────

describe("memory doctor", () => {
  it("reports config, database, schema, bindings, hooks, worker and Ollama", async () => {
    const home = tempHome();
    const env = envFor(home);
    const cred = path.join(home, ".config", "mycobrain", "credentials");
    write(path.join(cred, "memory-service.url"), "postgresql://svc:pw@127.0.0.1:1/db");
    write(path.join(cred, "claude-code.credential"), "k".repeat(43));
    write(env.MYCOBRAIN_MEMORY_CONFIG as string, JSON.stringify({
      databaseUrlRef: `file:${path.join(cred, "memory-service.url")}`,
      bindings: { "claude-code": { audience: "mcp.claude-code", credentialRef: `file:${path.join(cred, "claude-code.credential")}` } },
    }));
    write(path.join(home, ".claude", "settings.json"), mergeHooks(null, "claude-code", "mycobrain-memory").text);
    const queries: string[] = [];
    const rows = await memoryDoctor({
      env,
      open: async () => ({
        query: (async (sql: string) => {
          queries.push(sql);
          if (sql.includes("to_regnamespace")) return { rows: [{ present: true, v11: true, v08: true }] };
          return { rows: [{}] };
        }) as never,
        close: async () => undefined,
      }),
      fetchImpl: async () => new Response(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }), { status: 200 }),
      worker: () => ({ running: false, heartbeat_at: null }),
    });
    const by = Object.fromEntries(rows.map((r) => [r.label, r]));
    expect(by["Memory config"].status).toBe("ok");
    expect(by["Memory database"].status).toBe("ok");
    expect(by["Memory database"].detail).not.toContain("pw");
    expect(by["Memory schema"].detail).toBe("0001-0011 applied");
    expect(by["Binding claude-code"].status).toBe("ok");
    expect(by["Hooks claude-code"].status).toBe("ok");
    expect(by["Memory worker"].status).toBe("warn");
    expect(by["Memory embeddings"].status).toBe("ok");
  });

  it("no config: one failing line that says what to run", async () => {
    const rows = await memoryDoctor({ env: envFor(tempHome()) });
    expect(rows).toEqual([expect.objectContaining({ status: "fail", label: "Memory config", fix: "Run `mycobrain-setup memory`." })]);
  });
});
