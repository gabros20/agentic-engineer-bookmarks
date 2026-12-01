// Run the LIVE search pipeline (lib/search-pipeline.ts — the exact code the Vercel engine runs) in a
// plain Node script, for the eval harness and ad-hoc ranking checks.
//
// Data comes from the local public/data files (the same files the sync publishes to R2). The two model
// calls go through the Worker's low-CPU relay (POST /ai/embed, /ai/rerank), exactly like
// lib/server/search-engine.ts (endpoint + secret: see relayConfig). So a ranking measured here is the ranking production serves for the same data.
//
// The TypeScript pipeline is loaded through jiti with the "@/" alias (tsx can't resolve the extensionless
// "@/scripts/lib/embed" import that lib/bookmark-search.ts re-exports).

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import { loadConfig, readRepoEnvLocal } from "./autosync-config.mjs";

const root = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const AI_TIMEOUT_MS = 20_000;

/**
 * The relay to call: EVAL_RELAY_URL, else the deployed Worker from the sync config (`workerUrl`), else
 * SEARCH_ENDPOINT (in .env.local that's usually a local `wrangler dev`). Secret: SEARCH_PROXY_SECRET
 * from the environment or .env.local (the same one the doctor's relay check uses).
 */
export function relayConfig() {
  const envLocal = readRepoEnvLocal();
  const endpoint = (process.env.EVAL_RELAY_URL || loadConfig().workerUrl || process.env.SEARCH_ENDPOINT || envLocal.SEARCH_ENDPOINT)
    ?.replace(/\/+$/, "");
  const secret = process.env.SEARCH_PROXY_SECRET ?? envLocal.SEARCH_PROXY_SECRET;
  if (!endpoint || !secret) {
    throw new Error("no relay: set EVAL_RELAY_URL (or the sync config workerUrl) and SEARCH_PROXY_SECRET (env or .env.local)");
  }
  return { endpoint, secret };
}

async function relay(config, path, body) {
  const res = await fetch(`${config.endpoint}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Proxy-Secret": config.secret },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(AI_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status} ${await res.text().catch(() => "")}`.trim());
  return res.json();
}

/** The SearchAi adapter over the Worker relay (mirrors relayAi in lib/server/search-engine.ts). */
export function relayAi(config = relayConfig()) {
  return {
    async embed(texts) {
      return (await relay(config, "/ai/embed", { texts })).vectors;
    },
    async rerank(query, contexts) {
      return (await relay(config, "/ai/rerank", { query, contexts })).response;
    },
  };
}

let jiti;
/** Import a repo TypeScript module (with the "@/" alias). */
export function importTs(relPath) {
  jiti ??= createJiti(import.meta.url, { alias: { "@": root } });
  return jiti.import(join(root, relPath));
}

/**
 * The LLM query expansion exactly as production makes it (lib/server/query-expand.ts, the /api/expand
 * prompt + model): query → { translation, rewrites }. Needs OPENROUTER_API_KEY (env or .env.local).
 */
export async function queryRewriter() {
  if (!process.env.OPENROUTER_API_KEY) {
    const key = readRepoEnvLocal().OPENROUTER_API_KEY;
    if (!key) throw new Error("OPENROUTER_API_KEY not set (env or .env.local): needed for --rewrites");
    process.env.OPENROUTER_API_KEY = key;
  }
  const { expandQuery } = await importTs("lib/server/query-expand.ts");
  return (query) => expandQuery(query);
}

/**
 * Load the pipeline + the local index once. Returns `search({ query, precision, rewrites?, limit? })`
 * → score-desc `{ id, score }[]`, plus the index meta.
 */
export async function createLocalEngine({ dataDir = join(root, "public/data"), ai } = {}) {
  const pipeline = await importTs("lib/search-pipeline.ts");
  const [meta, bin, rerankDocs, lunrJson] = await Promise.all([
    readFile(join(dataDir, "search-index-bge.meta.json"), "utf8").then(JSON.parse),
    readFile(join(dataDir, "search-index-bge.bin")),
    readFile(join(dataDir, "rerank-docs.json"), "utf8").then(JSON.parse),
    readFile(join(dataDir, "lunr-index.json"), "utf8").then(JSON.parse),
  ]);
  // Buffer → its own ArrayBuffer (a pooled Buffer can share a larger one).
  const arrayBuffer = bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength);
  const data = pipeline.buildSearchData(meta, arrayBuffer, rerankDocs, lunrJson);
  const adapter = ai ?? relayAi();
  return {
    meta,
    search: (request) => pipeline.runSearch(data, adapter, request),
  };
}
