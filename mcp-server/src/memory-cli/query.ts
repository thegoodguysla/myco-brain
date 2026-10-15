/**
 * Turning a prompt into something the store can rank against.
 *
 * The gateway's lexical search uses websearch_to_tsquery, which ANDs every
 * content word. That is right for a search box and wrong for a prompt: a real
 * sentence becomes five required terms that nothing satisfies, so a hook would
 * fire on every prompt, return nothing, and look installed. Broadening to OR
 * lets ts_rank do the ranking: more matched terms sort higher, none is required.
 */

const STOP = new Set([
  "the", "a", "an", "and", "or", "but", "if", "then", "than", "that", "this",
  "these", "those", "is", "are", "was", "were", "be", "been", "being", "am",
  "do", "does", "did", "doing", "have", "has", "had", "having", "of", "in",
  "on", "at", "to", "for", "with", "from", "by", "about", "into", "over",
  "why", "how", "what", "when", "where", "who", "which", "not", "no", "so",
  "it", "its", "we", "our", "you", "your", "i", "me", "my", "he", "she",
  "they", "them", "there", "here", "can", "could", "should", "would", "will",
  "just", "now", "get", "got", "make", "made", "use", "used", "using", "as",
  "please", "let", "lets", "want", "need", "some", "any", "all", "also",
]);

/**
 * An OR query of the distinctive terms in `query`, or null when nothing
 * distinctive survives. Null is better than a query that silently matches
 * nothing: the caller falls back to an unranked recent slice.
 */
export function broaden(query: string | null | undefined, maxTerms = 14): string | null {
  if (!query) return null;
  const words: string[] = [];
  const seen = new Set<string>();
  for (const raw of query.split(/[^A-Za-z0-9_.-]+/)) {
    const w = raw.replace(/^[._-]+|[._-]+$/g, "").toLowerCase();
    if (w.length < 3 || STOP.has(w) || seen.has(w)) continue;
    seen.add(w);
    words.push(w);
    if (words.length >= maxTerms) break;
  }
  return words.length ? words.join(" or ") : null;
}

/**
 * The known entity a piece of text names, or null. Whole-word, case-insensitive;
 * whichever name appears FIRST in the text wins, and a longer name wins a tie
 * at the same position. Conservative on purpose: naming the wrong entity costs
 * more than naming none.
 */
export function entityIn(text: string | null | undefined, entities: string[]): string | null {
  if (!text || !entities.length) return null;
  const norm = (s: string) => " " + s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() + " ";
  const hay = norm(text);
  let best: { at: number; len: number; name: string } | null = null;
  for (const name of entities) {
    const cue = norm(name).trim();
    if (!cue) continue;
    const at = hay.indexOf(` ${cue} `);
    if (at === -1) continue;
    if (!best || at < best.at || (at === best.at && cue.length > best.len)) {
      best = { at, len: cue.length, name };
    }
  }
  return best ? best.name : null;
}

/** Short prompts ("yes", "go on", "fix it") carry no terms worth ranking against. */
export const MIN_PROMPT_CHARS = 40;

// ── focus: prefer the client a prompt names ────────────────────────────────

/** Words too common in house slugs to say which client a prompt means. */
const GENERIC_SLUG_WORDS = new Set([
  "street", "avenue", "road", "park", "parks", "group", "studio", "studios", "company", "partners", "project",
  "projects", "client", "clients", "house", "office", "team", "agency", "design", "services", "landscape",
  "architecture", "unassigned", "internal", "holdings", "global",
]);

export interface Focus {
  houses: string[];
  entities: string[];
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The houses and entities a prompt names, from the binding's catalog. An
 * entity matches by its whole name. A house matches by its slug read as words
 * ("maple street hoa"), or by a distinctive word of its slug that no other
 * house shares ("riverton" in riverton-parks). Empty when it names none.
 */
export function promptFocus(prompt: string | null | undefined, houses: string[], entities: string[], neutral: string[] = []): Focus {
  if (!prompt) return { houses: [], entities: [] };
  const said = new Set(words(prompt));
  const phrase = ` ${words(prompt).join(" ")} `;
  const counted = new Map<string, number>();
  const candidates = houses.filter((h) => h !== "unassigned" && !neutral.includes(h));
  for (const h of candidates) for (const w of new Set(words(h))) counted.set(w, (counted.get(w) ?? 0) + 1);
  const named = candidates.filter((h) => {
    const ws = words(h);
    if (phrase.includes(` ${ws.join(" ")} `)) return true;
    return ws.some((w) => w.length >= 5 && !STOP.has(w) && !GENERIC_SLUG_WORDS.has(w) && counted.get(w) === 1 && said.has(w));
  });
  const norm = (s: string) => ` ${words(s).join(" ")} `;
  const ents = entities.filter((e) => words(e).length && phrase.includes(norm(e)));
  return { houses: named, entities: ents };
}

/**
 * Re-rank recall rows for a focused prompt, keeping the store's order inside
 * each group: first rows about what the prompt names (its entities, its
 * houses, and the houses those entities are filed in), then rows that belong
 * to no client (no house, a neutral house such as the owner's own, or
 * `unassigned`). Rows about a client the prompt did not name are left out.
 * With no focus, or when no row matches it, the rows come back unchanged:
 * a wrong guess must cost nothing.
 */
export function applyFocus<T extends { house_slug: string | null; entity_name: string | null }>(
  rows: T[], focus: Focus, neutral: string[], limit: number,
): T[] {
  if (!focus.houses.length && !focus.entities.length) return rows.slice(0, limit);
  const houses = new Set(focus.houses);
  const entities = new Set(focus.entities);
  for (const r of rows) if (r.entity_name && entities.has(r.entity_name) && r.house_slug) houses.add(r.house_slug);
  const inFocus = (r: T) => (r.entity_name !== null && entities.has(r.entity_name)) || (r.house_slug !== null && houses.has(r.house_slug));
  const focused = rows.filter(inFocus);
  if (!focused.length) return rows.slice(0, limit);
  const neutralSet = new Set([...neutral, "unassigned"]);
  const rest = rows.filter((r) => !inFocus(r) && (!r.house_slug || neutralSet.has(r.house_slug)));
  return [...focused, ...rest].slice(0, limit);
}
