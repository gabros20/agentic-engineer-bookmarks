// Cloudflare search Worker. Since Dec 2026 the LIVE search runs on Vercel (lib/server/search-engine.ts):
// on Workers Free a request gets ~10 ms of CPU and the ranking needs far more, so /search died with
// error 1102. This Worker is now mostly a thin, low-CPU relay for the Vercel engine:
//
//   GET  /data/<key>  stream a published search file from R2 (manifest.json, v/<version>/<file>)
//   POST /ai/embed    { texts }            -> { vectors }   (bge-m3 via the AI binding)
//   POST /ai/rerank   { query, contexts }  -> { response }  (bge-reranker-base)
//   GET  /archive     stream all-bookmarks.json (session-gated /api/archive is the only caller)
//   GET  /sync-status the sync heartbeat
//   POST /search      the same pipeline (lib/search-pipeline.ts) in-Worker — a fallback only
//   POST /embed       dev-only batch embeddings (EMBED_SECRET)
//
// Every route except /embed is gated by the server-only X-Proxy-Secret. Ranking math is shared with
// the Vercel engine (lib/search-pipeline.ts → lib/bookmark-search.ts + lib/rerank-core.ts).

import {
  EMBED_MODEL,
  RERANK_MODEL,
  buildSearchData,
  runSearch,
  type LoadedSearchData,
  type PackedMeta,
  type SearchAi,
} from "@/lib/search-pipeline";
import type { SearchPrecision } from "@/lib/bookmark-search";

// --- Minimal ambient types (worker has no @cloudflare/workers-types installed) -------------
interface R2ObjectBody {
  arrayBuffer(): Promise<ArrayBuffer>;
  json<T = unknown>(): Promise<T>;
  text(): Promise<string>;
  // Present on both a real R2 object and the dev HTTP-fallback Response, so /archive
  // can stream the raw bookmark archive through without buffering it into memory.
  body: ReadableStream | null;
  // Quoted ETag (R2 objects only; undefined on the dev HTTP-fallback Response).
  httpEtag?: string;
}
interface R2Bucket {
  get(key: string): Promise<R2ObjectBody | null>;
  head(key: string): Promise<{ httpEtag: string } | null>;
}
interface Env {
  AI: { run: (model: string, input: unknown) => Promise<any> };
  // DEV: base URL of a static server exposing public/data (e.g. http://localhost:8080/data).
  DATA_BASE_URL?: string;
  // PROD (T8): private R2 bucket holding the packed index + rerank docs + lunr index AND the raw
  // bookmark archive (all-bookmarks.json, served by /archive). fetchAsset() prefers this over
  // DATA_BASE_URL when present; an R2 miss falls back to DATA_BASE_URL only in dev (see fetchAsset).
  // This is the T8 lockdown: none of the data is publicly downloadable from Vercel anymore.
  SEARCH_DATA?: R2Bucket;
  // Shared secret gating /search (T4). The browser no longer calls the Worker directly — an
  // authenticated Vercel proxy (app/api/search) is the ONLY caller, forwarding this secret in
  // the `X-Proxy-Secret` header. Unset OR a mismatched header → /search returns 401, so the
  // billable bge-m3 + reranker pipeline can't be hit directly. Set for prod via `wrangler secret
  // put SEARCH_PROXY_SECRET`; local `wrangler dev` reads it from worker/.dev.vars.
  SEARCH_PROXY_SECRET?: string;
  // Shared secret gating the billable /embed route. /embed is a dev-only tool (the bge-m3
  // re-embed job runs it via `wrangler dev`); on the deployed Worker it must NOT be a public
  // billable endpoint. Unset -> /embed is disabled (403). Set -> callers must send a matching
  // `X-Embed-Secret` header. /search stays public (search is for all visitors).
  EMBED_SECRET?: string;
}

// ============================ Data loading (per isolate, versioned) ========================
// Cached in module scope behind a single in-flight promise: the first request triggers the load,
// concurrent requests await the same promise. Swappable prod source = R2 (T5); DEV = HTTP.
//
// Versioned publish (scripts/upload-r2.mjs): the four search files live under `v/<version>/…` and
// `manifest.json` (written LAST) names the live version — so an isolate either sees the old set or
// the new set, never a half-uploaded mix (a new .meta with an old .bin used to be able to map
// vectors onto the wrong posts). Without a manifest (before the first versioned publish, or in
// dev) the legacy flat keys are read. Each isolate re-checks the manifest ETag at most once a
// minute and reloads when it changed, so new data goes live without waiting for isolate eviction.

type LoadedData = LoadedSearchData;

type Manifest = { version: string; files: Record<string, string>; publishedAt?: string };
type DataCache = { data: LoadedData; version: string; manifestEtag: string | null; checkedAt: number };

const MANIFEST_KEY = "manifest.json";
const MANIFEST_RECHECK_MS = 60_000;
let dataCache: DataCache | null = null;
let dataPromise: Promise<DataCache> | null = null;

async function fetchAsset(env: Env, name: string): Promise<R2ObjectBody> {
  if (env.SEARCH_DATA) {
    const obj = await env.SEARCH_DATA.get(name);
    if (obj) return obj;
    // R2 miss. In PROD there is no DATA_BASE_URL (removed from wrangler.jsonc at the T8 lockdown),
    // so a genuinely-missing object is a hard, visible error. In local `wrangler dev` the bound
    // bucket is an EMPTY local simulation, so every get() misses — fall through to the HTTP dev
    // server (DATA_BASE_URL in worker/.dev.vars) instead of failing, keeping eval/dev offline-friendly.
    if (!env.DATA_BASE_URL) throw new Error(`R2 object not found: ${name}`);
  }
  const base = env.DATA_BASE_URL ?? "http://localhost:8080/data";
  const res = await fetch(`${base}/${name}`);
  if (!res.ok) throw new Error(`fetch ${name} failed: ${res.status}`);
  return res as unknown as R2ObjectBody;
}

async function loadData(env: Env, key: (name: string) => string): Promise<LoadedData> {
  const [meta, binBuf, rerankDocs, lunrJson] = await Promise.all([
    fetchAsset(env, key("search-index-bge.meta.json")).then((a) => a.json<PackedMeta>()),
    fetchAsset(env, key("search-index-bge.bin")).then((a) => a.arrayBuffer()),
    fetchAsset(env, key("rerank-docs.json")).then((a) => a.json<Record<string, string>>()),
    fetchAsset(env, key("lunr-index.json")).then((a) => a.json<object>()),
  ]);
  return buildSearchData(meta, binBuf, rerankDocs, lunrJson);
}

async function loadVersioned(env: Env): Promise<DataCache> {
  let manifest: Manifest | null = null;
  let manifestEtag: string | null = null;
  if (env.SEARCH_DATA) {
    const obj = await env.SEARCH_DATA.get(MANIFEST_KEY);
    if (obj) {
      manifest = await obj.json<Manifest>();
      manifestEtag = obj.httpEtag ?? null;
    }
  }
  const data = await loadData(env, (name) => manifest?.files?.[name] ?? name);
  return { data, version: manifest?.version ?? "legacy", manifestEtag, checkedAt: Date.now() };
}

async function initData(env: Env): Promise<DataCache> {
  // At most once a minute per isolate, a metadata-only head() of the manifest (one R2 round trip,
  // on the request path so THIS request already gets fresh data — with one user and long idle gaps,
  // a background check would hand the first search after a publish the old data). Changed → drop
  // the old set FIRST (rather than holding two copies in memory) and reload.
  if (dataCache && env.SEARCH_DATA && Date.now() - dataCache.checkedAt > MANIFEST_RECHECK_MS) {
    dataCache.checkedAt = Date.now();
    try {
      const head = await env.SEARCH_DATA.head(MANIFEST_KEY);
      if ((head?.httpEtag ?? null) !== dataCache.manifestEtag) dataCache = null;
    } catch {
      // R2 blip: keep serving the cached set; the next check is a minute away.
    }
  }
  if (dataCache) return dataCache;
  // `??=` alone would memoize a REJECTED promise forever (a transient R2/dev-server blip on the
  // first request would 500 every subsequent /search until the isolate is evicted). On failure,
  // reset dataPromise to null so the NEXT request retries a fresh load; concurrent requests share
  // the one in-flight promise.
  if (!dataPromise) {
    dataPromise = loadVersioned(env)
      .then((cache) => {
        dataCache = cache;
        return cache;
      })
      .finally(() => {
        dataPromise = null;
      });
  }
  return dataPromise;
}

/** The AI binding as the shared pipeline's model adapter. */
function workerAi(env: Env): SearchAi {
  return {
    async embed(texts) {
      const emb = await env.AI.run(EMBED_MODEL, { text: texts, truncate_inputs: true });
      return (emb?.data ?? emb) as number[][];
    },
    async rerank(query, contexts) {
      const rr = await env.AI.run(RERANK_MODEL, { query, contexts });
      return (rr?.response ?? []) as Array<{ id: number; score: number }>;
    },
  };
}

// ========================================= CORS ============================================
// T4: /search is now called ONLY server-to-server by the Vercel proxy (app/api/search), never
// from a browser, so no cross-origin reflection is needed — the X-Proxy-Secret check is the
// real gate. A minimal static header set is kept only so a stray browser OPTIONS/POST still
// gets a sane, harmless response.
const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, X-Proxy-Secret",
};

function json(body: unknown, status: number, cors: Record<string, string> = CORS_HEADERS): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...cors },
  });
}

// ======================================== Handler ==========================================
type SearchBody = {
  query?: unknown;
  precision?: unknown;
  rewrites?: unknown;
  translation?: unknown;
  limit?: unknown;
};

async function handleSearch(request: Request, env: Env): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  let body: SearchBody;
  try {
    body = (await request.json()) as SearchBody;
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const { query, precision } = body;
  if (typeof query !== "string" || (precision !== "exact" && precision !== "broad")) {
    return json({ error: 'body must be { query: string, precision: "exact"|"broad" }' }, 400);
  }
  if (!query.trim()) return json({ results: [] }, 200);
  const rewrites = Array.isArray(body.rewrites) ? body.rewrites.filter((r): r is string => typeof r === "string") : [];
  const limit = typeof body.limit === "number" ? body.limit : undefined;
  try {
    const loaded = await initData(env);
    const results = await runSearch(loaded.data, workerAi(env), {
      query,
      precision: precision as SearchPrecision,
      translation: typeof body.translation === "string" ? body.translation : undefined,
      rewrites,
      limit,
    });
    // x-data-version lets the sync confirm a fresh publish is actually being served.
    return json({ results, phase: "reranked" }, 200, { ...CORS_HEADERS, "x-data-version": loaded.version });
  } catch (err) {
    console.error("search failed:", err);
    return json({ error: "search failed" }, 500);
  }
}

/** Constant-string compare is fine: the secret is high-entropy and never echoed back. */
function authorized(request: Request, env: Env): boolean {
  return Boolean(env.SEARCH_PROXY_SECRET) && request.headers.get("X-Proxy-Secret") === env.SEARCH_PROXY_SECRET;
}

// GET /data/<key> — the published search files, streamed from R2 to the Vercel search engine (no
// buffering, so it stays far inside the free plan's CPU budget). Only the manifest and the files it
// can name are served — never the archive (that has its own /archive route) or arbitrary keys.
const SEARCH_FILES = new Set(["search-index-bge.meta.json", "search-index-bge.bin", "rerank-docs.json", "lunr-index.json"]);
// media-enrich.json: the image descriptions the MCP/chat show next to a post (lib/server/bookmark-service).
const FIXED_DATA_FILES = new Set([MANIFEST_KEY, "media-enrich.json"]);
function allowedDataKey(key: string): boolean {
  if (FIXED_DATA_FILES.has(key) || SEARCH_FILES.has(key)) return true;
  const m = key.match(/^v\/[0-9a-f]{6,64}\/([^/]+)$/);
  return Boolean(m && SEARCH_FILES.has(m[1]));
}

async function handleData(request: Request, env: Env, key: string): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  if (!allowedDataKey(key)) return json({ error: "not found" }, 404);
  try {
    // Conditional GET: the engine re-checks manifest.json once a minute with its ETag.
    const ifNoneMatch = request.headers.get("If-None-Match");
    if (ifNoneMatch && env.SEARCH_DATA) {
      const head = await env.SEARCH_DATA.head(key);
      if (head && etagMatches(ifNoneMatch, head.httpEtag)) {
        return new Response(null, { status: 304, headers: { etag: head.httpEtag, "cache-control": "no-store" } });
      }
    }
    const obj = await fetchAsset(env, key);
    const headers: Record<string, string> = { "cache-control": "no-store", "content-type": "application/octet-stream" };
    if (obj.httpEtag) headers.etag = obj.httpEtag;
    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    if (/not found/i.test(String(err))) return json({ error: "not found" }, 404);
    console.error("data failed:", err);
    return json({ error: "data failed" }, 500);
  }
}

// POST /ai/embed, /ai/rerank — the two model calls of the Vercel engine, relayed through the AI
// binding (an awaited model call costs almost no Worker CPU). Bounded so the relay can't be used as a
// general-purpose embedding service even with the secret.
const AI_MAX_TEXTS = 16;
const AI_MAX_CONTEXTS = 64;
const AI_MAX_CHARS = 4000;

async function handleAi(request: Request, env: Env, op: string): Promise<Response> {
  if (!authorized(request, env)) return json({ error: "unauthorized" }, 401);
  let body: { texts?: unknown; query?: unknown; contexts?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return json({ error: "invalid JSON body" }, 400);
  }
  const ai = workerAi(env);
  try {
    if (op === "embed") {
      const texts = body.texts;
      if (!Array.isArray(texts) || !texts.length || texts.length > AI_MAX_TEXTS || !texts.every((t) => typeof t === "string" && t.length <= AI_MAX_CHARS)) {
        return json({ error: `texts: 1–${AI_MAX_TEXTS} strings of ≤ ${AI_MAX_CHARS} chars` }, 400);
      }
      return json({ vectors: await ai.embed(texts as string[]) }, 200);
    }
    if (op === "rerank") {
      const { query, contexts } = body;
      const valid =
        typeof query === "string" &&
        query.length <= AI_MAX_CHARS &&
        Array.isArray(contexts) &&
        contexts.length <= AI_MAX_CONTEXTS &&
        contexts.every((c) => c && typeof (c as { text?: unknown }).text === "string" && (c as { text: string }).text.length <= AI_MAX_CHARS);
      if (!valid) return json({ error: `{ query, contexts: ≤ ${AI_MAX_CONTEXTS} × { text } }` }, 400);
      return json({ response: await ai.rerank(query as string, contexts as Array<{ text: string }>) }, 200);
    }
    return json({ error: "not found" }, 404);
  } catch (err) {
    console.error(`ai ${op} failed:`, err);
    return json({ error: "ai failed" }, 502);
  }
}

// GET /archive — stream the raw bookmark archive (all-bookmarks.json) to the AUTHENTICATED
// Vercel proxy (app/api/archive), which the browser's data Web Worker calls to render the cards.
// Gated by the SAME X-Proxy-Secret as /search: before T8 this file was a public static asset at
// /data/all-bookmarks.json on Vercel — the user's entire private archive, downloadable by anyone
// with the URL. Now it lives only in private R2 and is reachable solely through this secret-gated
// endpoint behind a session-checked proxy. Streams the body through (no in-memory buffering) via
// the shared fetchAsset loader, so it transparently uses R2 in prod and the dev HTTP fallback locally.
function etagMatches(ifNoneMatch: string, etag: string): boolean {
  const strip = (t: string) => t.trim().replace(/^W\//, "");
  return ifNoneMatch.split(",").some((t) => strip(t) === strip(etag));
}

async function handleArchive(request: Request, env: Env): Promise<Response> {
  if (!env.SEARCH_PROXY_SECRET || request.headers.get("X-Proxy-Secret") !== env.SEARCH_PROXY_SECRET) {
    return json({ error: "unauthorized" }, 401);
  }
  try {
    // Conditional GET: the browser caches the archive in IndexedDB and revalidates with
    // If-None-Match, so an unchanged archive (the daily sync changes it at most once a day) is a
    // metadata-only head() + 304 instead of streaming ~12 MB out of R2. Weak/strong forms compare
    // equal, since a compressing hop can weaken the tag on the way back.
    const ifNoneMatch = request.headers.get("If-None-Match");
    if (ifNoneMatch && env.SEARCH_DATA) {
      const head = await env.SEARCH_DATA.head("all-bookmarks.json");
      if (head && etagMatches(ifNoneMatch, head.httpEtag)) {
        return new Response(null, { status: 304, headers: { etag: head.httpEtag, "cache-control": "private, no-cache" } });
      }
    }
    const obj = await fetchAsset(env, "all-bookmarks.json");
    const headers: Record<string, string> = {
      "content-type": "application/json",
      // Revalidate every time; the browser-side cache is IndexedDB, keyed by this ETag.
      "cache-control": "private, no-cache",
    };
    if (obj.httpEtag) headers.etag = obj.httpEtag;
    return new Response(obj.body, { status: 200, headers });
  } catch (err) {
    // Don't leak R2 keys / DATA_BASE_URL / internal detail to the caller (mirrors handleSearch).
    console.error("archive failed:", err);
    return json({ error: "archive failed" }, 500);
  }
}

// GET /sync-status — when the Mac's sync autopilot last succeeded (sync-status.json, written on every
// successful run, even one with no new bookmarks) and when the live search data was published (the
// manifest). Lets the app show "Synced 2 h ago" and flag a sync that silently stopped. Same
// X-Proxy-Secret gate as /search and /archive; only timestamps + a count leave the bucket.
async function handleSyncStatus(request: Request, env: Env): Promise<Response> {
  if (!env.SEARCH_PROXY_SECRET || request.headers.get("X-Proxy-Secret") !== env.SEARCH_PROXY_SECRET) {
    return json({ error: "unauthorized" }, 401);
  }
  const headers = { ...CORS_HEADERS, "cache-control": "no-store" };
  if (!env.SEARCH_DATA) return json({ syncedAt: null, count: null, publishedAt: null }, 200, headers);
  try {
    const [status, manifest] = await Promise.all([env.SEARCH_DATA.get("sync-status.json"), env.SEARCH_DATA.get(MANIFEST_KEY)]);
    const sync = status ? await status.json<{ syncedAt?: string; count?: number }>().catch(() => null) : null;
    const live = manifest ? await manifest.json<Manifest>().catch(() => null) : null;
    return json({ syncedAt: sync?.syncedAt ?? null, count: sync?.count ?? null, publishedAt: live?.publishedAt ?? null }, 200, headers);
  } catch (err) {
    console.error("sync-status failed:", err);
    return json({ error: "sync-status failed" }, 500);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith("/data/")) {
      if (request.method === "GET") return handleData(request, env, decodeURIComponent(url.pathname.slice("/data/".length)));
      return json({ error: "method not allowed" }, 405);
    }

    if (url.pathname === "/ai/embed" || url.pathname === "/ai/rerank") {
      if (request.method === "POST") return handleAi(request, env, url.pathname.slice("/ai/".length));
      return json({ error: "method not allowed" }, 405);
    }

    if (url.pathname === "/sync-status") {
      if (request.method === "GET") return handleSyncStatus(request, env);
      return json({ error: "method not allowed" }, 405);
    }

    if (url.pathname === "/search") {
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
      if (request.method === "POST") return handleSearch(request, env);
      return json({ error: "method not allowed" }, 405);
    }

    if (url.pathname === "/archive") {
      if (request.method === "GET") return handleArchive(request, env);
      return json({ error: "method not allowed" }, 405);
    }

    // POST /embed — batch bge-m3 embeddings for the re-embed pipeline (T1). Billable, so it
    // is gated behind EMBED_SECRET: disabled entirely unless the secret is set AND the caller
    // sends a matching X-Embed-Secret header. The deployed /search Worker leaves EMBED_SECRET
    // unset, so /embed is inert in prod; the re-embed job sets it in worker/.dev.vars.
    if (request.method === "POST" && url.pathname === "/embed") {
      if (!env.EMBED_SECRET || request.headers.get("X-Embed-Secret") !== env.EMBED_SECRET) {
        return Response.json({ error: "forbidden" }, { status: 403 });
      }
      try {
        const body = (await request.json()) as { texts?: unknown };
        const texts = body?.texts;
        if (!Array.isArray(texts) || !texts.every((t) => typeof t === "string")) {
          return Response.json({ error: "body must be { texts: string[] }" }, { status: 400 });
        }
        const result = await env.AI.run("@cf/baai/bge-m3", { text: texts, truncate_inputs: true });
        const vectors: number[][] = result?.data ?? result;
        return Response.json({ vectors });
      } catch (err) {
        console.error("embed failed:", err);
        return Response.json({ error: "embed failed" }, { status: 500 });
      }
    }

    return json({ ok: true, routes: ["GET /data/<key>", "POST /ai/embed", "POST /ai/rerank", "GET /archive", "GET /sync-status", "POST /search", "POST /embed"] }, 200);
  },
};
