// The server-side search pipeline, shared by the Vercel search engine (lib/server/search-engine.ts,
// the live path) and the Cloudflare Worker's /search (kept as a fallback). Both run THIS code, so a
// query ranks the same wherever it runs; only the model calls differ (Worker: env.AI binding; Vercel:
// the Worker's /ai relay), passed in as a `SearchAi` adapter. Ranking math itself stays in
// lib/bookmark-search.ts + lib/rerank-core.ts — this file only assembles the steps.
//
//   query → static synonym expansions ⊕ LLM rewrites (≤ 8) → bge-m3 embeddings
//         → lunr keyword ⊕ multi-vector search → runHybridPipeline (RRF) → bge-reranker blend → top N
//
// Why it moved off the Worker (Dec 2026): on Workers Free a request gets ~10 ms of CPU; this pipeline
// needs ~35–280 ms warm and ~1.6 s cold, so most searches died with error 1102.

import lunr from "lunr";
import {
  expandSemanticQueries,
  keywordSearch,
  multiVectorSearch,
  runHybridPipeline,
  type SearchIndexPayload,
  type SearchPrecision,
  type SearchResult,
} from "@/lib/bookmark-search";
import { RERANK_WINDOW, blendRerankScores, type RerankCandidate } from "@/lib/rerank-core";

export const EMBED_MODEL = "@cf/baai/bge-m3";
export const RERANK_MODEL = "@cf/baai/bge-reranker-base";
export const DEFAULT_SEARCH_LIMIT = 240;

/** The two model calls the pipeline needs. */
export type SearchAi = {
  /** bge-m3 embeddings for each text (raw text, no prefix; oversized inputs truncated). */
  embed(texts: string[]): Promise<number[][]>;
  /** bge-reranker-base: [{ id: index into contexts, score: 0..1 }]. */
  rerank(query: string, contexts: Array<{ text: string }>): Promise<Array<{ id: number; score: number }>>;
};

export type PackedMeta = {
  model: string;
  dimensions: number;
  count: number;
  vector_count: number;
  items: Array<{ id: string; part?: number }>;
};

export type LoadedSearchData = {
  index: SearchIndexPayload;
  rerankDocs: Record<string, string>;
  keywordIndex: lunr.Index;
};

/** Build the in-memory index from the four published files (search-index-bge.meta.json + .bin,
 *  rerank-docs.json, lunr-index.json). */
export function buildSearchData(
  meta: PackedMeta,
  bin: ArrayBuffer,
  rerankDocs: Record<string, string>,
  lunrJson: object,
): LoadedSearchData {
  const int8 = new Int8Array(bin);
  const dim = meta.dimensions;
  if (int8.length !== meta.vector_count * dim) {
    throw new Error(`bin size ${int8.length} != ${meta.vector_count} × ${dim}`);
  }
  // Each item's embedding is a zero-copy Int8Array view into the shared buffer. lib's
  // dotProduct(queryFloat, itemInt8) reads a[i]*b[i] over these views. int8 values are the on-disk
  // normalized-float × 127 encoding, so dot ≈ 127 × cosine (lib INT8_VECTOR_SCALE).
  const items = meta.items.map((m, r) => ({
    id: m.id,
    part: m.part,
    embedding: int8.subarray(r * dim, (r + 1) * dim) as unknown as number[],
  }));
  const index: SearchIndexPayload = {
    ok: true,
    schema_version: "3.0",
    model: meta.model,
    dimensions: dim,
    encoding: "int8_normalized",
    count: meta.count,
    vector_count: meta.vector_count,
    items,
    // NO prefix_scheme: bge-m3 is prefix-free. runHybridPipeline keys its bge broad-mode floors off
    // model === "@cf/baai/bge-m3", so they are active here.
  };
  return { index, rerankDocs, keywordIndex: lunr.Index.load(lunrJson) };
}

/** Remove unpaired UTF-16 surrogates (valid emoji pairs kept): Workers AI hard-errors (3030/3043)
 *  on any input that carries one. */
export function stripLoneSurrogates(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/** The English translation of a non-English query, as sent by a client: a trimmed string of sane
 *  length that differs from the query, else undefined (never trust the body's shape). */
export function normalizeTranslation(value: unknown, query: string): string | undefined {
  if (typeof value !== "string") return undefined;
  const t = value.trim();
  if (!t || t.length > 300 || t.toLowerCase() === query.trim().toLowerCase()) return undefined;
  return t;
}

/** Static expansions + LLM rewrites: dedupe (trim+lowercase), keep order, cap at 8. */
export function mergeExpansions(staticExpansions: string[], rewrites: string[]): string[] {
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const candidate of [...staticExpansions, ...rewrites]) {
    const key = candidate.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push(candidate);
  }
  return merged.slice(0, 8);
}

/** Workers AI intermittently returns transient 3043/3030 errors on both models: bounded retry with
 *  jitter. Callers decide what exhaustion means (rerank degrades to hybrid order; embed fails). */
export async function retryTransientAI<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts) throw err;
      await new Promise((resolve) => setTimeout(resolve, 150 * attempt + Math.random() * 200));
    }
  }
}

/** Rerank the top RERANK_WINDOW and blend 0.6·cross-encoder + 0.4·hybrid; on failure keep the
 *  hybrid order (silent-skip contract, mirrors lib/rerank.ts). */
async function rerankWindow(
  ai: SearchAi,
  results: SearchResult[],
  rerankDocs: Record<string, string>,
  rerankQuery: string,
): Promise<RerankCandidate[]> {
  const window = results.slice(0, RERANK_WINDOW);
  const tail = results.slice(RERANK_WINDOW);
  if (!rerankQuery.trim() || window.length < 2) return results;
  const contexts = window.map((r) => ({ text: stripLoneSurrogates(rerankDocs[r.id] ?? "") }));
  try {
    const resp = await retryTransientAI(() => ai.rerank(stripLoneSurrogates(rerankQuery), contexts));
    const ceScores = new Array(window.length).fill(0);
    for (const { id, score } of resp) {
      if (Number.isInteger(id) && id >= 0 && id < ceScores.length) ceScores[id] = score;
    }
    return [...blendRerankScores(window, ceScores), ...tail];
  } catch {
    return results;
  }
}

export type SearchRequest = {
  query: string;
  precision: SearchPrecision;
  /** English translation of a non-English query (LLM, /api/expand): embedded, and the rerank query. */
  translation?: string;
  rewrites?: string[];
  limit?: number;
};

/** Run one search. Returns score-desc `{ id, score }` rows. Throws only if embedding fails. */
export async function runSearch(
  data: LoadedSearchData,
  ai: SearchAi,
  request: SearchRequest,
): Promise<Array<{ id: string; score: number }>> {
  const q = request.query.trim();
  if (!q) return [];
  const translation = normalizeTranslation(request.translation, q);
  const rewrites = [translation, ...(request.rewrites ?? [])].filter(
    (r): r is string => typeof r === "string" && r.trim().length > 0,
  );
  const limit = request.limit && request.limit > 0 ? Math.floor(request.limit) : DEFAULT_SEARCH_LIMIT;
  const { index, rerankDocs, keywordIndex } = data;

  // 1. exact → [normalized query]; broad → up to 8 synonym-expanded variants + LLM rewrites.
  const expandedQueries = mergeExpansions(expandSemanticQueries(q, request.precision), rewrites);
  if (!expandedQueries.length) return [];

  // 2. Embed every variant (no fallback if this fails: the caller degrades instead).
  const embeddings = await retryTransientAI(() => ai.embed(expandedQueries.map(stripLoneSurrogates)));

  // 3. Keyword (raw query) ⊕ vectors (all variants, max-pooled per id across chunk parts), merged by
  //    the shared hybrid pipeline. A bare single-token exact query gets the handle-recovery weighting.
  const keywordResults = keywordSearch(keywordIndex, q);
  const pooledVectorResults = multiVectorSearch(index, embeddings);
  const bareHandle = request.precision === "exact" && q.split(/\s+/).filter(Boolean).length === 1;
  const finalHybrid = runHybridPipeline(keywordResults, pooledVectorResults, request.precision, index, { bareHandle });

  // 4. Rerank against the English translation of a non-English query, else the query's own words
  //    (NOT a rewrite: reranking an English query against a paraphrase drops exact-title hits).
  const reranked = await rerankWindow(ai, finalHybrid, rerankDocs, translation ?? q);

  // 5. A pasted title or quote wins: posts containing the whole query verbatim (≥ 4 words) go first.
  const pinned = pinVerbatimMatches(reranked, rerankDocs, q);
  return pinned.slice(0, limit).map((r) => ({ id: r.id, score: r.score }));
}

const normalizeForMatch = (s: string) =>
  s
    .toLowerCase()
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * Someone who pastes an article title ("How to Create the Right Skill for Your AI Agent") or a quote
 * wants THAT post, but the cross-encoder reads mostly the post text, so an exact title match could sit
 * at #9 (eval 2026-12). A query of ≥ VERBATIM_MIN_WORDS words found verbatim (case/punctuation-blind)
 * in a candidate's rerank doc (author, text, article title + excerpt, quote, thread) moves to the top,
 * keeping the reranked order among them and among the rest. Paraphrases never match verbatim.
 */
const VERBATIM_MIN_WORDS = 4;
export function pinVerbatimMatches<T extends { id: string; score: number }>(
  results: T[],
  rerankDocs: Record<string, string>,
  query: string,
): T[] {
  const phrase = normalizeForMatch(query);
  if (phrase.split(" ").length < VERBATIM_MIN_WORDS) return results;
  const hits: T[] = [];
  const rest: T[] = [];
  for (const r of results) {
    const doc = rerankDocs[r.id];
    if (doc && ` ${normalizeForMatch(doc)} `.includes(` ${phrase} `)) hits.push(r);
    else rest.push(r);
  }
  if (!hits.length) return results;
  const top = rest[0]?.score ?? 0;
  // Keep scores monotonic for callers that read them: pinned posts sit just above the best of the rest.
  return [...hits.map((r, i) => ({ ...r, score: Math.max(r.score, top + 0.001 * (hits.length - i)) })), ...rest];
}

/**
 * Posts most similar to a given post ("more like this"), straight from its stored vectors: no
 * embedding call, no rerank, so it is free and fast. Uses up to 3 of the post's vectors (the post
 * itself first, then e.g. its image description or an article chunk), max-pooled per candidate like a
 * multi-variant query. Scores are cosine similarity (0..1). [] when the id isn't in the index.
 */
export function relatedPosts(data: LoadedSearchData, id: string, limit = 20): Array<{ id: string; score: number }> {
  const parts = data.index.items.filter((item) => item.id === id);
  if (!parts.length) return [];
  const ordered = [...parts.filter((p) => p.part === undefined), ...parts.filter((p) => p.part !== undefined)].slice(0, 3);
  // Stored vectors are int8 = normalized float × 127: back to floats for the query side.
  const queries = ordered.map((item) => Array.from(item.embedding as unknown as Int8Array, (v) => v / 127));
  return multiVectorSearch(data.index, queries)
    .filter((r) => r.id !== id)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, Math.floor(limit)))
    .map((r) => ({ id: r.id, score: Number((r.score / 127).toFixed(4)) }));
}
