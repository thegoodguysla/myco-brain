/**
 * `mycobrain-memory service install|uninstall|print`: one background service
 * that runs `mycobrain-memory worker`, as a launchd agent on macOS or a
 * systemd user unit on Linux.
 *
 * One service, not one per job: the worker schedules its own tasks, so there
 * is a single thing to install, a single log, and a single thing to stop.
 *
 * `print` renders the file and changes nothing. `install` writes it and loads
 * it; `uninstall` unloads it and removes the file. Rendering is pure so it can
 * be tested without touching the real user's LaunchAgents or systemd.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { parseArgs, UsageError } from "../args.js";
import { configPath, loadConfig, type Env } from "../config.js";
import { EXIT, type Io } from "../context.js";
import { workerSettings } from "./settings.js";

export const LAUNCHD_LABEL = "dev.mycobrain.memory-worker";
export const SYSTEMD_UNIT = "mycobrain-memory-worker.service";

export interface ServiceSpec {
  node: string;
  script: string;
  /** Where the service's own stdout and stderr go. The worker's structured log is separate. */
  logFile: string;
  path: string;
  /** Extra environment for the service: only the config location, never a credential. */
  env: Record<string, string>;
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderLaunchd(spec: ServiceSpec): string {
  const env = { PATH: spec.path, ...spec.env };
  const envXml = Object.entries(env).map(([k, v]) => `      <key>${xml(k)}</key>\n      <string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${LAUNCHD_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(spec.node)}</string>
      <string>${xml(spec.script)}</string>
      <string>worker</string>
    </array>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>30</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>${xml(spec.logFile)}</string>
    <key>StandardErrorPath</key>
    <string>${xml(spec.logFile)}</string>
  </dict>
</plist>
`;
}

function systemdQuote(s: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `"${s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
}

export function renderSystemd(spec: ServiceSpec): string {
  const env = { PATH: spec.path, ...spec.env };
  const envLines = Object.entries(env).map(([k, v]) => `Environment=${systemdQuote(`${k}=${v}`)}`).join("\n");
  return `[Unit]
Description=Myco Brain memory worker (harvest, embeddings, outbox, Dream)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=${systemdQuote(spec.node)} ${systemdQuote(spec.script)} worker
${envLines}
Restart=on-failure
RestartSec=30
KillSignal=SIGTERM
TimeoutStopSec=60
StandardOutput=append:${spec.logFile}
StandardError=append:${spec.logFile}

[Install]
WantedBy=default.target
`;
}

export type Platform = "launchd" | "systemd";

export function servicePath(platform: Platform, env: Env): string {
  const home = env.HOME ?? "";
  if (platform === "launchd") return path.join(home, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
  const base = env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(base, "systemd", "user", SYSTEMD_UNIT);
}

export function defaultSpec(io: Io, script: string): ServiceSpec {
  const cfg = loadConfig(io.env);
  const settings = workerSettings(io.env, cfg);
  const env: Record<string, string> = {};
  // Pin the config the user is configuring now, so the service reads the same one.
  if (io.env.MYCOBRAIN_MEMORY_CONFIG) env.MYCOBRAIN_MEMORY_CONFIG = configPath(io.env);
  if (io.env.MYCOBRAIN_STATE_DIR) env.MYCOBRAIN_STATE_DIR = settings.stateDir;
  if (io.env.HOME) env.HOME = io.env.HOME;
  return {
    node: process.execPath,
    script,
    logFile: path.join(settings.stateDir, "logs", "worker.service.log"),
    // A service starts with almost no PATH; the subscription CLIs and pg_dump
    // live in user and package-manager directories.
    path: [...new Set([
      path.dirname(process.execPath),
      ...(io.env.HOME ? [path.join(io.env.HOME, ".local", "bin")] : []),
      "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
      ...(io.env.PATH ?? "").split(path.delimiter).filter(Boolean),
    ])].join(path.delimiter),
    env,
  };
}

export function render(platform: Platform, spec: ServiceSpec): string {
  return platform === "launchd" ? renderLaunchd(spec) : renderSystemd(spec);
}

function detectPlatform(flag: string | undefined): Platform {
  if (flag === "launchd" || flag === "macos") return "launchd";
  if (flag === "systemd" || flag === "linux") return "systemd";
  if (flag) throw new UsageError("--platform must be launchd or systemd");
  if (process.platform === "darwin") return "launchd";
  if (process.platform === "linux") return "systemd";
  throw new UsageError(`no service manager support for ${process.platform}; run \`mycobrain-memory worker\` under your own supervisor`);
}

function run(cmd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")[0] ?? "" };
}

export async function cmdService(io: Io, argv: string[], script: string): Promise<number> {
  const a = parseArgs(argv, { values: ["platform"] });
  const action = a.positionals[0];
  if (!action || !["install", "uninstall", "print"].includes(action)) throw new UsageError("service needs: print | install | uninstall [--platform launchd|systemd]");
  const platform = detectPlatform(a.flags.platform);
  const spec = defaultSpec(io, script);
  const file = servicePath(platform, io.env);
  if (action === "print") {
    io.err(`Would be written to ${file}:`);
    io.out(render(platform, spec));
    return EXIT.OK;
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  if (action === "install") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.mkdirSync(path.dirname(spec.logFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, render(platform, spec), { mode: 0o644 });
    if (platform === "launchd") {
      run("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
      const r = run("launchctl", ["bootstrap", `gui/${uid}`, file]);
      if (!r.ok) {
        io.err(`Wrote ${file}, but launchctl could not load it: ${r.out}`);
        return EXIT.FAIL;
      }
    } else {
      const reload = run("systemctl", ["--user", "daemon-reload"]);
      const enable = reload.ok ? run("systemctl", ["--user", "enable", "--now", SYSTEMD_UNIT]) : reload;
      if (!enable.ok) {
        io.err(`Wrote ${file}, but systemctl could not start it: ${enable.out}`);
        return EXIT.FAIL;
      }
    }
    io.out(JSON.stringify({ installed: file, platform, log: spec.logFile }));
    return EXIT.OK;
  }
  // uninstall
  if (platform === "launchd") run("launchctl", ["bootout", `gui/${uid}/${LAUNCHD_LABEL}`]);
  else run("systemctl", ["--user", "disable", "--now", SYSTEMD_UNIT]);
  const existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  if (platform === "systemd") run("systemctl", ["--user", "daemon-reload"]);
  io.out(JSON.stringify({ uninstalled: existed ? file : null, platform }));
  return EXIT.OK;
}
