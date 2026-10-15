/**
 * Finding 21 of the second 1.3 stranger test: a harvest run must not leave an
 * empty folder in ~/.claude/projects. A fake runner stands in for `claude`;
 * HOME is a temp directory.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { claudeProjectDirName, removeEmptyClaudeProject, selectProvider, type Runner } from "./model.js";

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-model-cwd-"));
}

// ── finding 21: no empty project folder per harvest run ────────────────────

describe("the harvest child leaves no folder in ~/.claude/projects (finding 21)", () => {
  it("runs in one stable directory under the state dir and removes the empty project folder it caused", async () => {
    const home = tempHome();
    const workDir = path.join(home, "state", "model-cwd");
    const projects = path.join(home, ".claude", "projects");
    // Someone else's project folder, and one with a file in it: never touched.
    fs.mkdirSync(path.join(projects, "-Users-rosa-site", "memory"), { recursive: true });
    const cwds: string[] = [];
    // A fake `claude`: like the real one, it creates its per-directory project folder.
    const runner: Runner = async (_argv, opts) => {
      cwds.push(opts.cwd);
      fs.mkdirSync(path.join(projects, claudeProjectDirName(fs.realpathSync(opts.cwd)), "memory"), { recursive: true });
      return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", result: "[]" }), stderr: "", timedOut: false };
    };
    const p = selectProvider({ provider: "claude-cli", command: process.execPath, timeoutSeconds: 5 }, { env: { HOME: home }, runner, workDir })!;
    expect(await p.complete("one")).toEqual({ text: "[]" });
    expect(await p.complete("two")).toEqual({ text: "[]" });
    expect(cwds).toEqual([workDir, workDir]);
    expect(fs.readdirSync(projects)).toEqual(["-Users-rosa-site"]);
    expect(fs.readdirSync(workDir)).toEqual([]);
  });

  it("keeps a matching project folder that holds a file", () => {
    const home = tempHome();
    const cwd = path.join(home, "work");
    fs.mkdirSync(cwd);
    const dir = path.join(home, ".claude", "projects", claudeProjectDirName(fs.realpathSync(cwd)));
    fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory", "notes.md"), "kept");
    expect(removeEmptyClaudeProject(home, cwd)).toBe(false);
    expect(fs.existsSync(path.join(dir, "memory", "notes.md"))).toBe(true);
    fs.rmSync(path.join(dir, "memory", "notes.md"));
    expect(removeEmptyClaudeProject(home, cwd)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("clears a stray file from the work directory before a run", async () => {
    const home = tempHome();
    const workDir = path.join(home, "state", "model-cwd");
    fs.mkdirSync(path.join(workDir, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(workDir, ".claude", "settings.json"), "{}");
    let seen: string[] = ["unset"];
    const runner: Runner = async (_argv, opts) => {
      seen = fs.readdirSync(opts.cwd);
      return { code: 0, stdout: JSON.stringify({ type: "result", subtype: "success", result: "[]" }), stderr: "", timedOut: false };
    };
    await selectProvider({ provider: "claude-cli", command: process.execPath, timeoutSeconds: 5 }, { env: { HOME: home }, runner, workDir })!.complete("p");
    expect(seen).toEqual([]);
  });
});
