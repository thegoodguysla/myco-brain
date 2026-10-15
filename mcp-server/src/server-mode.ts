/**
 * What this server process can actually do, decided once from its
 * environment, and what it tells agents as a result.
 *
 *   memory-only  memory configured (MEMORY_*), no engine API key. Only the
 *                memory tools are listed, and the instructions steer agents
 *                to them. The engine tools would fail with "No API key
 *                provided", so they are not offered.
 *   both         memory and engine. Both contracts, each naming its tools.
 *   engine-only  the engine, as before 1.3.
 *
 * Cursor, Windsurf and Claude Desktop have no hooks: the MCP instructions and
 * the tool list are the only guidance an agent there gets, so they must match
 * what works.
 */
import { MEMORY_CONTRACT, MEMORY_ONLY_INSTRUCTIONS } from "./agent-instructions.js";

export type ServerMode = "memory-only" | "both" | "engine-only";

export const MEMORY_TOOL_NAMES = ["brain_memory_context", "brain_memory_write"] as const;

type Env = Record<string, string | undefined>;

function set(env: Env, name: string): boolean {
  return Boolean(env[name]?.trim());
}

/** Any of the memory variables (or their _FILE forms) is set. */
export function memoryConfigured(env: Env): boolean {
  return ["MEMORY_DATABASE_URL", "MEMORY_DATABASE_URL_FILE", "MEMORY_GATEWAY_CREDENTIAL", "MEMORY_GATEWAY_CREDENTIAL_FILE", "MEMORY_GATEWAY_AUDIENCE"]
    .some((n) => set(env, n));
}

/** The engine can authenticate a call (the same keys resolveAuth reads). */
export function engineConfigured(env: Env): boolean {
  return set(env, "BRAIN_API_KEY") || set(env, "BRAIN_SERVICE_ROLE_KEY");
}

export function serverMode(env: Env): ServerMode {
  const memory = memoryConfigured(env);
  if (memory && !engineConfigured(env)) return "memory-only";
  if (memory) return "both";
  return "engine-only";
}

export function isMemoryTool(name: string): boolean {
  return (MEMORY_TOOL_NAMES as readonly string[]).includes(name);
}

/** The tools to list: in a memory-only install, the memory tools only. */
export function toolsForMode<T extends { name: string }>(tools: T[], mode: ServerMode): T[] {
  if (mode === "memory-only") return tools.filter((t) => isMemoryTool(t.name));
  return tools;
}

/** The MCP `instructions` for the mode. `engineInstructions` is the engine's own contract. */
export function instructionsForMode(mode: ServerMode, engineInstructions: string): string {
  if (mode === "memory-only") return MEMORY_ONLY_INSTRUCTIONS;
  if (mode === "both") {
    return `Two layers are connected through this server.

SHARED MEMORY (brain_memory_context, brain_memory_write): durable, source-backed facts shared by every agent, scoped by house.
${MEMORY_CONTRACT}

DOCUMENT ENGINE (brain_context_pack, brain_ingest, brain_search, brain_why and the rest): documents and the knowledge graph extracted from them. Use it for what was ingested; use shared memory for decisions, commitments, prices and preferences.
${engineInstructions}`;
  }
  return engineInstructions;
}

/** The answer to an engine tool called in a memory-only install. */
export function engineUnavailableMessage(name: string): string {
  return `${name} is not available in this install: the document engine is not configured (no BRAIN_API_KEY). `
    + "Use brain_memory_context to recall facts and brain_memory_write to record them.";
}
