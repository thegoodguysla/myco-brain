/**
 * What the stdio server tells agents, in each configuration. The pure checks
 * cover the decision; the spawned ones prove the real server lists and says
 * the same thing. No database is contacted: listing tools and reading the
 * instructions need none, and an engine tool in a memory-only install is
 * answered before any connection is made.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { describe, expect, it } from "vitest";
import { RUNTIME_CONTRACT } from "./agent-instructions.js";
import { engineConfigured, instructionsForMode, memoryConfigured, serverMode, toolsForMode } from "./server-mode.js";

const MEMORY_ENV = {
  MEMORY_DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none",
  MEMORY_GATEWAY_CREDENTIAL: "c".repeat(40),
  MEMORY_GATEWAY_AUDIENCE: "mcp.test",
};

describe("server mode", () => {
  it("memory configured and no engine key is memory-only", () => {
    expect(serverMode(MEMORY_ENV)).toBe("memory-only");
    expect(serverMode({ MEMORY_DATABASE_URL_FILE: "/x", MEMORY_GATEWAY_CREDENTIAL_FILE: "/y", MEMORY_GATEWAY_AUDIENCE: "mcp.cursor" })).toBe("memory-only");
    expect(serverMode({ ...MEMORY_ENV, BRAIN_API_KEY: "brain_ws_agent_secret" })).toBe("both");
    expect(serverMode({ BRAIN_API_KEY: "brain_ws_agent_secret" })).toBe("engine-only");
    expect(serverMode({})).toBe("engine-only");
    expect(memoryConfigured({ MEMORY_GATEWAY_AUDIENCE: "  " })).toBe(false);
    expect(engineConfigured({ BRAIN_SERVICE_ROLE_KEY: "eyJ..." })).toBe(true);
  });

  it("memory-only lists only the memory tools and names them in the instructions", () => {
    const tools = [{ name: "brain_context_pack" }, { name: "brain_ingest" }, { name: "brain_memory_context" }, { name: "brain_memory_write" }];
    expect(toolsForMode(tools, "memory-only").map((t) => t.name)).toEqual(["brain_memory_context", "brain_memory_write"]);
    expect(toolsForMode(tools, "both")).toHaveLength(4);
    const text = instructionsForMode("memory-only", RUNTIME_CONTRACT);
    expect(text).toContain("call brain_memory_context");
    expect(text).toContain("brain_memory_write");
    expect(text).not.toMatch(/Call brain_context_pack FIRST/);
    expect(text).not.toMatch(/brain_ingest the doc/);
  });

  it("both describes both layers; engine-only is unchanged", () => {
    const both = instructionsForMode("both", RUNTIME_CONTRACT);
    expect(both).toContain("SHARED MEMORY (brain_memory_context, brain_memory_write)");
    expect(both).toContain("DOCUMENT ENGINE (brain_context_pack, brain_ingest");
    expect(both).toContain(RUNTIME_CONTRACT);
    expect(instructionsForMode("engine-only", RUNTIME_CONTRACT)).toBe(RUNTIME_CONTRACT);
  });
});

const here = path.dirname(fileURLToPath(import.meta.url));
const pkg = path.resolve(here, "..");

async function connectServer(extraEnv: Record<string, string>): Promise<{ client: Client; close: () => Promise<void> }> {
  // An empty working directory and HOME: no .env and no user config can reach the server.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mycobrain-mode-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["--import", path.join(pkg, "node_modules", "tsx", "dist", "esm", "index.mjs"), path.join(pkg, "src", "index.ts")],
    env: { PATH: process.env.PATH ?? "", HOME: dir, ...extraEnv },
    cwd: dir,
    stderr: "ignore",
  });
  const client = new Client({ name: "mode-test", version: "0" });
  await client.connect(transport);
  return { client, close: async () => { await client.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

describe("the stdio server in each mode", () => {
  it("memory-only: two tools, memory-first instructions, engine tools answered with a pointer", async () => {
    const { client, close } = await connectServer(MEMORY_ENV);
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name).sort();
      expect(tools).toEqual(["brain_memory_context", "brain_memory_write"]);
      const text = client.getInstructions() ?? "";
      expect(text).toContain("call brain_memory_context");
      expect(text).not.toContain("Call brain_context_pack FIRST");
      const r = await client.callTool({ name: "brain_context_pack", arguments: { query: "x" } });
      expect(r.isError).toBe(true);
      const body = JSON.stringify(r.content);
      expect(body).toContain("not available in this install");
      expect(body).toContain("brain_memory_context");
      expect(body).not.toContain("No API key provided");
    } finally {
      await close();
    }
  }, 30_000);

  it("memory and engine: every tool, and instructions for both", async () => {
    const { client, close } = await connectServer({ ...MEMORY_ENV, BRAIN_API_KEY: "brain_00000000-0000-0000-0000-000000000001_agent_secret" });
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toContain("brain_context_pack");
      expect(tools).toContain("brain_memory_context");
      const text = client.getInstructions() ?? "";
      expect(text).toContain("SHARED MEMORY");
      expect(text).toContain("DOCUMENT ENGINE");
      const write = (await client.listTools()).tools.find((t) => t.name === "brain_memory_write");
      expect(write?.description).toContain("raw_payload (the source text");
    } finally {
      await close();
    }
  }, 30_000);
});
