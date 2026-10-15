/**
 * Embed: give every readable assertion a vector, so recall can match on
 * meaning instead of only on words.
 *
 * Local first: nomic-embed-text under Ollama costs nothing, needs no key and
 * keeps the database free of outbound network, because the vector is computed
 * here and handed to the gateway. OpenAI text-embedding-3-small is the option
 * for machines without Ollama.
 *
 * Re-embedding is content-addressed by the gateway: each vector is stored with
 * the digest of the text it came from, so a corrected assertion comes back in
 * `list_unembedded_assertions` and an unchanged one never does.
 *
 * An embedder that is down is a reason to stop quietly, not to fail every few
 * minutes: recall still works on words, and the backlog waits for next time.
 */
import { resolveCredentialRef, type Env } from "../config.js";
import type { FetchLike } from "../embed.js";
import type { Queryable } from "../db.js";
import type { Creds } from "../gateway.js";
import type { WorkerSettings } from "./settings.js";

/** Embeds a batch of documents, or returns null when the provider is unreachable. */
export interface Embedder {
  readonly provider: string;
  readonly model: string;
  readonly dimensions: number;
  embedDocuments(texts: string[], signal?: AbortSignal): Promise<number[][] | null>;
}

const DIMENSIONS: Record<string, number> = {
  "nomic-embed-text": 768,
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
};

// nomic-embed-text is trained with task prefixes: stored text is a document.
const DOCUMENT_PREFIX = "search_document: ";

export function makeEmbedder(s: WorkerSettings["embed"], env: Env, fetchImpl?: FetchLike): Embedder | null {
  if (s.provider === "none") return null;
  const doFetch: FetchLike = fetchImpl ?? ((url, init) => fetch(url, init));
  const dimensions = DIMENSIONS[s.model] ?? (s.provider === "openai" ? 1536 : 768);
  const call = async (url: string, init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<unknown> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await doFetch(url, { ...init, signal: controller.signal });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  };
  const valid = (vectors: unknown, n: number): number[][] | null => {
    if (!Array.isArray(vectors) || vectors.length !== n) return null;
    for (const v of vectors) {
      if (!Array.isArray(v) || v.length !== dimensions || !v.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
    }
    return vectors as number[][];
  };
  if (s.provider === "ollama") {
    return {
      provider: "ollama", model: s.model, dimensions,
      embedDocuments: async (texts, signal) => {
        const body = await call(`${s.url}/api/embed`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ model: s.model, input: texts.map((t) => DOCUMENT_PREFIX + t) }),
        }, 120_000, signal) as { embeddings?: unknown } | null;
        return body ? valid(body.embeddings, texts.length) : null;
      },
    };
  }
  return {
    provider: "openai", model: s.model, dimensions,
    embedDocuments: async (texts, signal) => {
      let key: string | undefined;
      try {
        key = resolveCredentialRef(s.apiKeyRef ?? "env:OPENAI_API_KEY", env);
      } catch {
        key = undefined;
      }
      if (!key) return null;
      const body = await call(`${s.url}/v1/embeddings`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({ model: s.model, input: texts }),
      }, 60_000, signal) as { data?: Array<{ embedding?: unknown; index?: number }> } | null;
      if (!body || !Array.isArray(body.data)) return null;
      const ordered = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((d) => d.embedding);
      return valid(ordered, texts.length);
    },
  };
}

export function asVector(values: number[]): string {
  return "[" + values.map((v) => v.toFixed(6)).join(",") + "]";
}

export interface EmbedSummary {
  embedded: number;
  batches: number;
  refused: number;
  skipped: string | null;
  still_missing: number | null;
  disabled?: boolean;
}

export async function runEmbed(db: Queryable, creds: Creds, embedder: Embedder,
  opts: { batch: number; maxPerRun: number; signal?: AbortSignal }): Promise<EmbedSummary> {
  const summary: EmbedSummary = { embedded: 0, batches: 0, refused: 0, skipped: null, still_missing: null };
  const reg = await db.query("select memory.register_embedding_model($1, $2, $3, $4, $5) as id",
    [creds.credential, creds.audience, embedder.provider, embedder.model, embedder.dimensions]);
  const modelId = String(reg.rows[0].id);
  let remaining = opts.maxPerRun;
  while (remaining > 0 && !opts.signal?.aborted) {
    const res = await db.query("select assertion_id::text as id, content from memory.list_unembedded_assertions($1, $2, $3::uuid, $4)",
      [creds.credential, creds.audience, modelId, Math.min(opts.batch, remaining)]);
    const rows = res.rows as Array<{ id: string; content: string }>;
    if (!rows.length) break;
    const vectors = await embedder.embedDocuments(rows.map((r) => r.content), opts.signal);
    if (!vectors) {
      summary.skipped = "embedder unreachable";
      break;
    }
    let stored = 0;
    for (let i = 0; i < rows.length; i++) {
      // No explicit vector cast: the service login has no privilege on the
      // extensions schema, so the untyped literal is coerced by the parameter.
      try {
        await db.query("select memory.record_assertion_embedding($1, $2, $3::uuid, $4::uuid, $5)",
          [creds.credential, creds.audience, rows[i].id, modelId, asVector(vectors[i])]);
        stored++;
      } catch (err) {
        // A row this binding may read but not write is the store's verdict,
        // not an outage: count it and move on.
        const code = (err as { code?: string }).code;
        if (code !== "42501" && code !== "22023") throw err;
        summary.refused++;
      }
    }
    summary.embedded += stored;
    summary.batches++;
    remaining -= rows.length;
    // The listing is newest first, so a batch that stored nothing would come back unchanged.
    if (!stored) break;
  }
  const left = await db.query("select count(*)::int as n from memory.list_unembedded_assertions($1, $2, $3::uuid, 2000)",
    [creds.credential, creds.audience, modelId]);
  summary.still_missing = Number(left.rows[0].n);
  return summary;
}
