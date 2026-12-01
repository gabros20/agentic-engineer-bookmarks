// Client-safe helper for the session-gated LLM query-expansion route
// (app/api/expand/route.ts; the passkey is retired). Plain module — no "use client" needed, it holds
// no component state, just a module-level cache (mirrors lib/digest-cache.ts's
// normalize-key convention) and a fetch wrapper.
//
// Hard non-blocking-failure contract: fetchQueryExpansion NEVER throws and NEVER
// hangs the caller past REWRITE_TIMEOUT_MS — on any failure (network error,
// non-OK response, invalid response shape, timeout, or caller-signalled abort)
// it resolves to NO_EXPANSION, which is exactly "proceed as if this call never happened."

/** The English translation of a non-English query (null for English) + English rewrites. */
export type QueryExpansion = { translation: string | null; rewrites: string[] };
export const NO_EXPANSION: QueryExpansion = Object.freeze({ translation: null, rewrites: [] }) as QueryExpansion;

export const REWRITE_TIMEOUT_MS = 1500;

const CACHE_MAX_ENTRIES = 50;
const cache = new Map<string, QueryExpansion>();

function normalize(query: string) {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

// F3 note: the route no longer reads `language` into its prompt (UI locale != query-text
// language, see app/api/expand/route.ts), so keying the cache on it is no longer necessary
// for correctness — but it's harmless to keep: worst case is a few extra cache misses if a
// bilingual user toggles UI language between identical searches, not a correctness bug, and
// changing the key shape isn't worth the churn in this fix wave.
function cacheKey(language: "en" | "hu", query: string) {
  return `${language}:${normalize(query)}`;
}

function rememberInCache(key: string, expansion: QueryExpansion) {
  // Map preserves insertion order; re-setting an existing key doesn't reorder
  // it unless we delete first, so delete-then-set both refreshes recency and
  // keeps the oldest entry as `.next().value` for drop-oldest eviction below.
  cache.delete(key);
  cache.set(key, expansion);
  if (cache.size > CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
}

/**
 * Fetch the LLM query expansion from /api/expand. Returns NO_EXPANSION on
 * ANY failure — non-OK response, network error, invalid response shape, the
 * internal REWRITE_TIMEOUT_MS timeout, or the caller's own `signal` aborting.
 * No retries (route cost containment, per brief). Results are cached
 * in-memory per `${language}:${normalizedQuery}`, capped at ~50 entries with
 * drop-oldest eviction.
 */
export async function fetchQueryExpansion(
  query: string,
  language: "en" | "hu",
  signal?: AbortSignal,
): Promise<QueryExpansion> {
  // F2 cheap guard: below this length a rewrite call is almost certainly mid-keystroke
  // noise (single letters, a stray character surviving the debounce). Chosen here — the
  // one call site that reaches the paid route — rather than in the caller, so every future
  // caller of fetchQueryExpansion inherits the guard for free.
  if (query.trim().length < 3) return NO_EXPANSION;

  const key = cacheKey(language, query);
  const cached = cache.get(key);
  if (cached) return cached;

  if (signal?.aborted) return NO_EXPANSION;

  const timeoutController = new AbortController();
  const timeoutId = setTimeout(() => timeoutController.abort(), REWRITE_TIMEOUT_MS);
  const onCallerAbort = () => timeoutController.abort();
  signal?.addEventListener("abort", onCallerAbort);

  try {
    const response = await fetch("/api/expand", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query, language }),
      signal: timeoutController.signal,
    });
    if (!response.ok) return NO_EXPANSION;

    const expansion = parseExpansion(await response.json());
    if (!expansion) return NO_EXPANSION;

    rememberInCache(key, expansion);
    return expansion;
  } catch {
    return NO_EXPANSION;
  } finally {
    clearTimeout(timeoutId);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

/** `{ translation?, rewrites }` from /api/expand, or null if the shape is wrong. */
export function parseExpansion(data: unknown): QueryExpansion | null {
  if (!data || typeof data !== "object") return null;
  const { rewrites, translation } = data as { rewrites?: unknown; translation?: unknown };
  if (!Array.isArray(rewrites)) return null;
  return {
    translation: typeof translation === "string" && translation.trim() ? translation.trim() : null,
    rewrites: rewrites.filter((r): r is string => typeof r === "string"),
  };
}
