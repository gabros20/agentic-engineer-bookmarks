import {
  buildSearchData,
  relatedPosts,
  runSearch,
  type LoadedSearchData,
  type PackedMeta,
  type SearchAi,
  type SearchRequest,
} from "@/lib/search-pipeline";
import { getWorkerConfig, type WorkerConfig } from "@/lib/server/search-upstream";

// The live search engine (Dec 2026). It runs the shared pipeline (lib/search-pipeline.ts) inside the
// Vercel function instead of the Cloudflare Worker: Workers Free allows ~10 ms of CPU per request and
// the ranking needs ~35–280 ms warm, ~1.6 s cold, so the Worker kept dying with error 1102. Here there
// is no such cap and no 128 MB isolate ceiling (Fluid compute keeps the instance, and this cache, warm
// between requests).
//
// Everything still comes from Cloudflare, through the Worker's low-CPU relay routes (same server-only
// X-Proxy-Secret as before — no new credentials on Vercel):
//   GET  /data/manifest.json, /data/v/<version>/<file>  the published index files (R2, streamed)
//   POST /ai/embed, /ai/rerank                          bge-m3 + bge-reranker-base (Workers AI)
//
// Versioning mirrors the Worker: at most once a minute a conditional GET of manifest.json (ETag); a new
// version is loaded and swapped in, so a publish goes live within a minute.

const MANIFEST_RECHECK_MS = 60_000;
const DATA_TIMEOUT_MS = 60_000;
const AI_TIMEOUT_MS = 10_000;
const FILES = ["search-index-bge.meta.json", "search-index-bge.bin", "rerank-docs.json", "lunr-index.json"] as const;

type Manifest = { version: string; files: Record<string, string> };
type Cache = { data: LoadedSearchData; version: string; etag: string | null; checkedAt: number };

let cache: Cache | null = null;
let loading: Promise<Cache> | null = null;

function workerConfig(): WorkerConfig {
  const config = getWorkerConfig();
  if (!config) throw new Error("search misconfigured: SEARCH_ENDPOINT / SEARCH_PROXY_SECRET unset");
  return config;
}

async function getData(config: WorkerConfig, key: string, init: { etag?: string | null } = {}): Promise<Response> {
  const res = await fetch(`${config.endpoint}/data/${key}`, {
    headers: { "X-Proxy-Secret": config.secret, ...(init.etag ? { "If-None-Match": init.etag } : {}) },
    signal: AbortSignal.timeout(DATA_TIMEOUT_MS),
    cache: "no-store",
  });
  if (!res.ok && res.status !== 304) throw new Error(`data ${key}: HTTP ${res.status}`);
  return res;
}

async function load(config: WorkerConfig): Promise<Cache> {
  let manifest: Manifest | null = null;
  let etag: string | null = null;
  try {
    const res = await getData(config, "manifest.json");
    manifest = (await res.json()) as Manifest;
    etag = res.headers.get("etag");
  } catch (err) {
    // No manifest yet (pre-versioned bucket) → the legacy flat keys.
    if (!/HTTP 404/.test(String(err))) throw err;
  }
  const key = (name: string) => manifest?.files?.[name] ?? name;
  const [meta, bin, rerankDocs, lunrJson] = await Promise.all([
    getData(config, key(FILES[0])).then((r) => r.json() as Promise<PackedMeta>),
    getData(config, key(FILES[1])).then((r) => r.arrayBuffer()),
    getData(config, key(FILES[2])).then((r) => r.json() as Promise<Record<string, string>>),
    getData(config, key(FILES[3])).then((r) => r.json() as Promise<object>),
  ]);
  return { data: buildSearchData(meta, bin, rerankDocs, lunrJson), version: manifest?.version ?? "legacy", etag, checkedAt: Date.now() };
}

/** The loaded index; concurrent callers share one in-flight load, and a failed load is retried next call. */
async function ensureData(): Promise<Cache> {
  const config = workerConfig();
  if (cache && Date.now() - cache.checkedAt > MANIFEST_RECHECK_MS) {
    cache.checkedAt = Date.now();
    try {
      const res = await getData(config, "manifest.json", { etag: cache.etag });
      // 200 = a new manifest (304 = unchanged): load the new set in the background, keep serving the
      // current one until it's ready (memory is plentiful here, unlike the Worker isolate).
      if (res.status === 200 && res.headers.get("etag") !== cache.etag) void refresh(config);
    } catch {
      // Relay blip: keep serving the cached set; the next check is a minute away.
    }
  }
  if (cache) return cache;
  return refresh(config);
}

function refresh(config: WorkerConfig): Promise<Cache> {
  if (!loading) {
    loading = load(config)
      .then((next) => {
        cache = next;
        return next;
      })
      .finally(() => {
        loading = null;
      });
  }
  return loading;
}

async function relay<T>(config: WorkerConfig, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(AI_TIMEOUT_MS);
  const res = await fetch(`${config.endpoint}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Proxy-Secret": config.secret },
    body: JSON.stringify(body),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

function relayAi(config: WorkerConfig, signal?: AbortSignal): SearchAi {
  return {
    async embed(texts) {
      return (await relay<{ vectors: number[][] }>(config, "/ai/embed", { texts }, signal)).vectors;
    },
    async rerank(query, contexts) {
      return (await relay<{ response: Array<{ id: number; score: number }> }>(config, "/ai/rerank", { query, contexts }, signal)).response;
    },
  };
}

export type EngineResult = { results: Array<{ id: string; score: number }>; phase: "reranked"; version: string };

/** Run a search on the local engine. Throws when the index can't load or embedding fails. */
export async function searchLocal(request: SearchRequest, signal?: AbortSignal): Promise<EngineResult> {
  const loaded = await ensureData();
  const results = await runSearch(loaded.data, relayAi(workerConfig(), signal), request);
  return { results, phase: "reranked", version: loaded.version };
}

/** Load (or re-check) the index without searching — the page-load warm-up. Never throws. */
export async function warmSearchEngine(): Promise<{ ok: boolean; version?: string; ms: number }> {
  const t0 = Date.now();
  try {
    const loaded = await ensureData();
    return { ok: true, version: loaded.version, ms: Date.now() - t0 };
  } catch (err) {
    console.error("[search-engine] warm-up failed:", err);
    return { ok: false, ms: Date.now() - t0 };
  }
}

/** "More like this" for one post from the loaded index (lib/search-pipeline.ts relatedPosts). */
export async function relatedLocal(id: string, limit = 20): Promise<Array<{ id: string; score: number }>> {
  const loaded = await ensureData();
  return relatedPosts(loaded.data, id, limit);
}
