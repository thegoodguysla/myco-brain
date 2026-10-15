import { describe, expect, it } from "vitest";
import {
  ensurePortableMemorySchema,
  MEMORY_NOT_CONFIGURED_MESSAGE,
  MEMORY_SCHEMA_PROBE_SQL,
  PortableMemoryConfigError,
  readPortableMemoryConfig,
  type PortableMemoryConfig,
} from "./portable-memory-db.js";

const credential = "c".repeat(40);

describe("memory store configuration", () => {
  it("is absent when no memory variable is set, even with an engine database", () => {
    expect(readPortableMemoryConfig({})).toBeNull();
    expect(readPortableMemoryConfig({ DATABASE_URL: "postgresql://engine@127.0.0.1/brain" })).toBeNull();
  });

  it("names every variable a user needs in the not-configured message", () => {
    for (const name of ["MEMORY_GATEWAY_CREDENTIAL", "MEMORY_GATEWAY_AUDIENCE", "MEMORY_DATABASE_URL", "DATABASE_URL"]) {
      expect(MEMORY_NOT_CONFIGURED_MESSAGE).toContain(name);
    }
  });

  it("uses a separate memory database when MEMORY_DATABASE_URL is set", () => {
    const config = readPortableMemoryConfig({
      MEMORY_DATABASE_URL: "postgresql://memory_service@127.0.0.1:5432/memory",
      DATABASE_URL: "postgresql://engine@127.0.0.1:5432/brain",
      MEMORY_GATEWAY_CREDENTIAL: credential,
      MEMORY_GATEWAY_AUDIENCE: "mcp.claude",
      MEMORY_DATABASE_SSL: "false",
    });
    expect(config).toMatchObject({
      mode: "separate-database",
      connectionString: "postgresql://memory_service@127.0.0.1:5432/memory",
      audience: "mcp.claude",
      ssl: false,
    });
    expect(config?.credential).toHaveLength(40);
  });

  it("falls back to the engine database when only the gateway identity is set", () => {
    const config = readPortableMemoryConfig({
      DATABASE_URL: "postgresql://engine@127.0.0.1:5432/brain",
      DATABASE_SSL: "false",
      MEMORY_GATEWAY_CREDENTIAL: credential,
      MEMORY_GATEWAY_AUDIENCE: "mcp.codex",
    });
    expect(config).toMatchObject({
      mode: "engine-database",
      connectionString: "postgresql://engine@127.0.0.1:5432/brain",
      ssl: false,
    });
    expect(readPortableMemoryConfig({
      SUPABASE_DB_URL: "postgresql://engine@db.example/postgres",
      MEMORY_GATEWAY_CREDENTIAL: credential,
      MEMORY_GATEWAY_AUDIENCE: "mcp.codex",
      MEMORY_DATABASE_SSL: "true",
    })).toMatchObject({ mode: "engine-database", ssl: { rejectUnauthorized: false } });
  });

  it("fails loudly when half-configured", () => {
    expect(() => readPortableMemoryConfig({ MEMORY_DATABASE_URL: "postgresql://x" })).toThrow("MEMORY_GATEWAY_CREDENTIAL");
    expect(() => readPortableMemoryConfig({
      MEMORY_DATABASE_URL: "postgresql://x",
      MEMORY_GATEWAY_CREDENTIAL: credential,
      MEMORY_GATEWAY_AUDIENCE: "Not A Slug",
    })).toThrow("MEMORY_GATEWAY_AUDIENCE");
    expect(() => readPortableMemoryConfig({ MEMORY_GATEWAY_AUDIENCE: "mcp.claude" })).toThrow("MEMORY_GATEWAY_CREDENTIAL");
    expect(() => readPortableMemoryConfig({
      MEMORY_GATEWAY_CREDENTIAL: credential,
      MEMORY_GATEWAY_AUDIENCE: "mcp.claude",
    })).toThrow(/MEMORY_DATABASE_URL nor DATABASE_URL/);
  });
});

describe("engine-database schema check", () => {
  const engineConfig = (url: string): PortableMemoryConfig => ({
    connectionString: url, credential, audience: "mcp.claude", ssl: false, mode: "engine-database",
  });

  function probeClient(found: number) {
    const calls: string[] = [];
    return {
      calls,
      query: async (sql: string) => {
        calls.push(sql);
        return { rows: [{ found }] };
      },
    };
  }

  it("refuses an engine database without the memory schema, naming the fix", async () => {
    const client = probeClient(0);
    const err = await ensurePortableMemorySchema(engineConfig("postgresql://engine/no-memory"), client).catch((e) => e);
    expect(err).toBeInstanceOf(PortableMemoryConfigError);
    expect(String(err.message)).toMatch(/Memory store not configured/);
    expect(String(err.message)).toMatch(/MEMORY_DATABASE_URL/);
    expect(client.calls).toEqual([MEMORY_SCHEMA_PROBE_SQL]);
  });

  it("refuses a partial memory schema", async () => {
    await expect(ensurePortableMemorySchema(engineConfig("postgresql://engine/partial"), probeClient(2)))
      .rejects.toBeInstanceOf(PortableMemoryConfigError);
  });

  it("accepts an installed schema once and remembers it", async () => {
    const config = engineConfig("postgresql://engine/with-memory");
    const client = probeClient(3);
    await ensurePortableMemorySchema(config, client);
    await ensurePortableMemorySchema(config, client);
    expect(client.calls).toHaveLength(1);
  });

  it("does not probe a separate memory database", async () => {
    const client = probeClient(0);
    await ensurePortableMemorySchema({ ...engineConfig("postgresql://memory"), mode: "separate-database" }, client);
    expect(client.calls).toHaveLength(0);
  });
});
