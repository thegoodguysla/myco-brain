/**
 * Query embeddings from a local Ollama, when one is running.
 *
 * A memory read must not depend on a local daemon, so every failure here
 * returns null and the caller falls back to lexical recall.
 *
 * nomic-embed-text is trained with task prefixes and loses real accuracy
 * without them: stored text is a document, a question is a query.
 */
export const EMBED_PROVIDER = "ollama";
export const DEFAULT_EMBED_MODEL = "nomic-embed-text";
export const EMBED_DIMENSIONS = 768;
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
const QUERY_PREFIX = "search_query: ";

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export async function embedQuery(
  text: string,
  opts: { baseUrl?: string; model?: string; timeoutMs: number; fetchImpl?: FetchLike },
): Promise<string | null> {
  if (!text.trim()) return null;
  const base = (opts.baseUrl || DEFAULT_OLLAMA_URL).replace(/\/+$/, "");
  const model = opts.model || DEFAULT_EMBED_MODEL;
  const doFetch: FetchLike = opts.fetchImpl ?? ((url, init) => fetch(url, init));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs);
  try {
    const res = await doFetch(`${base}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model, input: [QUERY_PREFIX + text] }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { embeddings?: unknown };
    const vec = Array.isArray(body.embeddings) ? body.embeddings[0] : null;
    if (!Array.isArray(vec) || vec.length !== EMBED_DIMENSIONS || !vec.every((v) => typeof v === "number")) {
      return null;
    }
    return "[" + (vec as number[]).map((v) => v.toFixed(6)).join(",") + "]";
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
