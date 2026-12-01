// GATE eval harness for the live search pipeline (bge-m3 + bge-reranker, lib/search-pipeline.ts).
//
// For every golden query in scripts/eval-queries.json it runs a search and scores the ranked ids:
// Recall@10 / MRR@10 / nDCG@10 per query class + overall, author precision@10 for handle queries, the
// overlap of Hungarian/English query pairs, and the broad-mode result counts ("broad tail"). Then it
// compares per class against a reference run (default: the committed scripts/eval-baseline-bge.json)
// and FAILS if any class's recall@10 drops more than CLASS_REGRESSION_TOLERANCE.
//
// The reference is scripts/eval-reference.json (committed; the accepted state of ranking). Each run
// is written to scripts/eval-runs/ (gitignored). `--accept` makes this run the new reference — do that
// only for a change that passed the gate (or a deliberate re-label, said in the commit).
// scripts/eval-baseline-bge.json (July 2026, 5.6k posts, before rewrites/author labels) is history.
//
// ENGINES
//   local (default)  the pipeline in-process (scripts/lib/local-search-engine.mjs): data from
//                    public/data, model calls via the deployed Worker's /ai relay. Same code + data
//                    as production → same ranking. Nothing to start first.
//   worker           POST <WORKER_URL>/search (a local `wrangler dev`; the deployed Worker's /search
//                    is CPU-capped on Workers Free and will 1102).
//
// USAGE
//   npm run eval:bge                                   # gate vs eval-reference.json
//   npm run eval:bge -- --class visual,recommend       # only these classes (gate skips the rest)
//   npm run eval:bge -- --compare scripts/eval-runs/2026-12-01.json
//   npm run eval:bge -- --accept                       # ALSO make this run the new reference
//   npm run eval:bge -- --engine worker                # WORKER_URL (default http://localhost:8787)
//   npm run eval:bge -- --verbose                      # print each query's top-10 hits
//   npm run eval:bge -- --no-rewrites                  # skip the LLM expansion. By default broad
//                                                      # queries get production's translation +
//                                                      # rewrites, cached in eval-rewrites-cache.json
//                                                      # (committed) so reruns compare like with
//                                                      # like; --refresh-rewrites regenerates them
//
// GOLDEN QUERY SHAPE
//   { query, class, precision: "exact"|"broad", relevant: [{id, note}], relevant_author?, pair?, note? }
//   - relevant: ids that must surface (≥ 1). Every id must exist in the index.
//   - relevant_author (handle classes): every post BY that handle counts as relevant. The labeled ids
//     go stale as the archive grows (newer posts by the same author rightly outrank them), so for these
//     queries recall10 IS author precision@10: the share of the top 10 written by them (of min(10, #posts)).
//   - pair (hu-en-pair): two queries sharing a pair key are the same need in two languages; reported as
//     pair_overlap10 = |top10 ∩ top10| / 10 (1.0 = identical results).
//
// HONESTY NOTE: with --no-rewrites no LLM expansion is sent (production sends it for broad queries), so
// paraphrase / hu-topic / hu-en-pair are a lower bound. Compare runs of the same mode.

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const QUERIES_PATH = join(root, "scripts/eval-queries.json");
const ARCHIVE_PATH = join(root, "public/data/all-bookmarks.json");
const REFERENCE_PATH = join(root, "scripts/eval-reference.json");
const RUNS_DIR = join(root, "scripts/eval-runs");
const REWRITES_CACHE_PATH = join(root, "scripts/eval-rewrites-cache.json");

const { values: args } = parseArgs({
  options: {
    engine: { type: "string", default: "local" },
    class: { type: "string" },
    compare: { type: "string", default: REFERENCE_PATH },
    out: { type: "string" },
    accept: { type: "boolean", default: false },
    concurrency: { type: "string", default: "4" },
    verbose: { type: "boolean", default: false },
    rewrites: { type: "boolean", default: true },
    "refresh-rewrites": { type: "boolean", default: false },
  },
  allowNegative: true,
});

const TOP_K = 10;
// The FULL floored result set (production caps at 240) so the broad-tail count is the true post-floor size.
const RESULT_LIMIT = 100000;
const CLASS_REGRESSION_TOLERANCE = 0.1;
const VALID_PRECISIONS = new Set(["exact", "broad"]);
const VALID_CLASSES = new Set([
  "en-topic",
  "hu-topic",
  "handle",
  "article-title",
  "phrase",
  "paraphrase",
  "visual",
  "video-speech",
  "recommend",
  "entity-mention",
  "hu-en-pair",
]);

const today = new Date().toISOString().slice(0, 10);
const onlyClasses = args.class ? new Set(args.class.split(",").map((s) => s.trim())) : null;
const outPath = resolve(args.out ?? join(RUNS_DIR, `${today}${args.rewrites ? "" : "-no-rewrites"}${onlyClasses ? "-partial" : ""}.json`));

// ---- inputs ----
console.log("loading golden queries + archive…");
const [allQueries, archive] = await Promise.all([
  readFile(QUERIES_PATH, "utf8").then(JSON.parse),
  readFile(ARCHIVE_PATH, "utf8").then(JSON.parse),
]);
const posts = Array.isArray(archive) ? archive : archive.tweets;
const handleOf = (p) => String(p.author?.screen_name ?? p.author?.username ?? p.author?.handle ?? "").toLowerCase();
const postsByAuthor = new Map();
for (const p of posts) {
  const h = handleOf(p);
  if (!h) continue;
  if (!postsByAuthor.has(h)) postsByAuthor.set(h, new Set());
  postsByAuthor.get(h).add(String(p.id));
}
const postById = new Map(posts.map((p) => [String(p.id), p]));
const goldenQueries = onlyClasses ? allQueries.filter((q) => onlyClasses.has(q.class)) : allQueries;

// ---- engine ----
let engine;
let engineLabel;
let meta;
if (args.engine === "local") {
  const { createLocalEngine, relayConfig } = await import("./lib/local-search-engine.mjs");
  engine = await createLocalEngine();
  meta = engine.meta;
  engineLabel = `local pipeline (relay ${relayConfig().endpoint})`;
} else if (args.engine === "worker") {
  const { readRepoEnvLocal } = await import("./lib/autosync-config.mjs");
  const workerUrl = process.env.WORKER_URL ?? "http://localhost:8787";
  const secret = process.env.SEARCH_PROXY_SECRET ?? readRepoEnvLocal().SEARCH_PROXY_SECRET;
  if (!secret) throw new Error("SEARCH_PROXY_SECRET not set (env or .env.local)");
  meta = JSON.parse(await readFile(join(root, "public/data/search-index-bge.meta.json"), "utf8"));
  engineLabel = `worker ${workerUrl}`;
  engine = {
    async search({ query, precision, translation, rewrites, limit }) {
      const res = await fetch(`${workerUrl}/search`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Proxy-Secret": secret },
        body: JSON.stringify({ query, precision, translation, rewrites, limit }),
      });
      if (!res.ok) throw new Error(`/search ${res.status} for "${query}": ${(await res.text()).slice(0, 200)}`);
      return (await res.json()).results;
    },
  };
} else {
  throw new Error(`unknown --engine ${args.engine} (local | worker)`);
}

// ---- LLM rewrites for broad queries (cached; production makes them via /api/expand) ----
let rewritesCache = {};
if (args.rewrites) {
  if (existsSync(REWRITES_CACHE_PATH) && !args["refresh-rewrites"]) {
    rewritesCache = JSON.parse(await readFile(REWRITES_CACHE_PATH, "utf8"));
  }
  // Entries are { translation, rewrites } (a bare array = the pre-translation format: regenerate).
  const missing = goldenQueries.filter((q) => q.precision === "broad" && !Array.isArray(rewritesCache[q.query]?.rewrites));
  if (missing.length) {
    const { queryRewriter } = await import("./lib/local-search-engine.mjs");
    const rewrite = await queryRewriter();
    console.log(`generating LLM rewrites for ${missing.length} broad queries…`);
    await Promise.all(missing.map(async (q) => (rewritesCache[q.query] = await rewrite(q.query))));
    await writeFile(REWRITES_CACHE_PATH, JSON.stringify(rewritesCache, null, 2) + "\n");
  }
}
const expansionFor = (q) => (args.rewrites && q.precision === "broad" ? rewritesCache[q.query] ?? {} : {});

// ---- validate golden queries (fail loudly) ----
const indexIds = new Set(meta.items.map((m) => m.id));
const problems = [];
const pairs = new Map();
for (const q of allQueries) {
  if (!Array.isArray(q.relevant) || q.relevant.length < 1) problems.push(`"${q.query}": relevant[] is empty`);
  if (!VALID_PRECISIONS.has(q.precision)) problems.push(`"${q.query}": invalid precision ${JSON.stringify(q.precision)}`);
  if (!VALID_CLASSES.has(q.class)) problems.push(`"${q.query}": unknown class ${JSON.stringify(q.class)}`);
  for (const r of q.relevant ?? []) if (!indexIds.has(r.id)) problems.push(`"${q.query}": relevant id ${r.id} not in index`);
  if (q.relevant_author && !postsByAuthor.has(q.relevant_author.toLowerCase())) {
    problems.push(`"${q.query}": relevant_author @${q.relevant_author} has no posts in the archive`);
  }
  if (q.pair) pairs.set(q.pair, (pairs.get(q.pair) ?? 0) + 1);
}
for (const [key, n] of pairs) if (n !== 2) problems.push(`pair "${key}" has ${n} queries (needs exactly 2)`);
if (problems.length) {
  console.error(`FATAL: ${problems.length} golden-query problem(s):`);
  for (const p of problems) console.error(`  ${p}`);
  process.exit(1);
}

console.log(`engine: ${engineLabel}`);
console.log(`index: count=${meta.count} vectors=${meta.vector_count} model=${meta.model}`);

// ---- metrics (binary relevance) ----
function recallAt10(ranked, relevantIds) {
  const top = new Set(ranked.slice(0, TOP_K).map((r) => r.id));
  let hits = 0;
  for (const id of relevantIds) if (top.has(id)) hits += 1;
  return hits / relevantIds.length;
}
function mrrAt10(ranked, relevantSet) {
  for (const [i, r] of ranked.slice(0, TOP_K).entries()) if (relevantSet.has(r.id)) return 1 / (i + 1);
  return 0;
}
function ndcgAt10(ranked, relevantSet) {
  let dcg = 0;
  for (const [i, r] of ranked.slice(0, TOP_K).entries()) if (relevantSet.has(r.id)) dcg += 1 / Math.log2(i + 2);
  const idealHits = Math.min(relevantSet.size, TOP_K);
  let idcg = 0;
  for (let i = 0; i < idealHits; i += 1) idcg += 1 / Math.log2(i + 2);
  return idcg > 0 ? dcg / idcg : 0;
}
const mean = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);
function percentile(sortedValues, p) {
  if (!sortedValues.length) return 0;
  const idx = Math.min(sortedValues.length - 1, Math.ceil((p / 100) * sortedValues.length) - 1);
  return sortedValues[Math.max(0, idx)];
}
const round = (x) => Number(x.toFixed(4));

// ---- evaluate (bounded concurrency; results keep golden order) ----
const perQuery = new Array(goldenQueries.length);
const topIds = new Map(); // query → top-10 ids (for pair overlap)
let done = 0;
const t0 = Date.now();
console.log(`evaluating ${goldenQueries.length} golden queries…`);
async function evaluate(i) {
  const q = goldenQueries[i];
  const started = Date.now();
  const { translation, rewrites } = expansionFor(q);
  const ranked = await engine.search({ query: q.query, precision: q.precision, translation: translation ?? undefined, rewrites, limit: RESULT_LIMIT });
  const ms = Date.now() - started;
  const authorIds = q.relevant_author ? postsByAuthor.get(q.relevant_author.toLowerCase()) : null;
  const relevantIds = q.relevant.map((r) => r.id);
  const relevantSet = new Set([...relevantIds, ...(authorIds ?? [])]);
  const top = ranked.slice(0, TOP_K);
  topIds.set(q.query, top.map((r) => r.id));
  const authorP10 = authorIds ? top.filter((r) => authorIds.has(r.id)).length / Math.min(TOP_K, authorIds.size) : undefined;
  const row = {
    query: q.query,
    class: q.class,
    precision: q.precision,
    recall10: authorIds ? authorP10 : recallAt10(ranked, relevantIds),
    mrr10: mrrAt10(ranked, relevantSet),
    ndcg10: ndcgAt10(ranked, relevantSet),
    resultCount: ranked.length,
    ms,
  };
  if (authorIds) row.author_p10 = authorP10;
  perQuery[i] = row;
  done += 1;
  console.log(`[${done}/${goldenQueries.length}] (${q.class}/${q.precision}) "${q.query.slice(0, 48)}" → n=${ranked.length} r@10=${row.recall10.toFixed(2)} ${ms}ms`);
  if (args.verbose) {
    for (const [k, r] of top.entries()) {
      const p = postById.get(r.id);
      const mark = relevantSet.has(r.id) ? "✓" : " ";
      console.log(`    ${mark} ${k + 1}. @${p ? handleOf(p) : "?"} ${String(p?.text ?? "").replace(/\s+/g, " ").slice(0, 90)}`);
    }
  }
}
const concurrency = Math.max(1, Number(args.concurrency) || 1);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, goldenQueries.length) }, async () => {
    while (next < goldenQueries.length) await evaluate(next++);
  }),
);

// ---- aggregate ----
function aggregate(rows) {
  const out = {
    n: rows.length,
    recall10: round(mean(rows.map((r) => r.recall10))),
    mrr10: round(mean(rows.map((r) => r.mrr10))),
    ndcg10: round(mean(rows.map((r) => r.ndcg10))),
  };
  const withAuthor = rows.filter((r) => r.author_p10 !== undefined);
  if (withAuthor.length) out.author_p10 = round(mean(withAuthor.map((r) => r.author_p10)));
  return out;
}
const classes = [...new Set(perQuery.map((r) => r.class))].sort();
const byClass = {};
for (const cls of classes) byClass[cls] = aggregate(perQuery.filter((r) => r.class === cls));
const overall = aggregate(perQuery);

// Hungarian/English pairs: how much of the top 10 the two phrasings share.
const pairRows = [];
for (const key of pairs.keys()) {
  const members = goldenQueries.filter((q) => q.pair === key);
  if (members.length !== 2) continue; // filtered out by --class
  const [a, b] = members.map((q) => topIds.get(q.query) ?? []);
  const shared = a.filter((id) => b.includes(id)).length;
  pairRows.push({ pair: key, queries: members.map((q) => q.query), overlap10: shared / TOP_K });
}
if (pairRows.length && byClass["hu-en-pair"]) byClass["hu-en-pair"].pair_overlap10 = round(mean(pairRows.map((p) => p.overlap10)));

const broadCounts = perQuery.filter((r) => r.precision === "broad").map((r) => r.resultCount).sort((a, b) => a - b);
const broadTail = { n: broadCounts.length, medianResultCount: percentile(broadCounts, 50), p90ResultCount: percentile(broadCounts, 90) };
const latencies = perQuery.map((r) => r.ms).sort((a, b) => a - b);
const latency = { p50: percentile(latencies, 50), p90: percentile(latencies, 90), max: latencies.at(-1) ?? 0 };

// ---- scorecard ----
console.log(`\n=== Scorecard (${engineLabel}) ===`);
const header = ["class", "n", "recall@10", "mrr@10", "ndcg@10", "extra"];
const extra = (a) =>
  [a.author_p10 !== undefined ? `author_p@10=${a.author_p10}` : "", a.pair_overlap10 !== undefined ? `pair_overlap@10=${a.pair_overlap10}` : ""]
    .filter(Boolean)
    .join(" ");
const scoreRows = [
  ...classes.map((c) => [c, byClass[c].n, byClass[c].recall10, byClass[c].mrr10, byClass[c].ndcg10, extra(byClass[c])]),
  ["OVERALL", overall.n, overall.recall10, overall.mrr10, overall.ndcg10, extra(overall)],
];
printTable(header, scoreRows);
console.log(`\nbroad tail (n=${broadTail.n}): median=${broadTail.medianResultCount} p90=${broadTail.p90ResultCount}`);
console.log(`latency per query: p50=${latency.p50}ms p90=${latency.p90}ms max=${latency.max}ms (wall ${((Date.now() - t0) / 1000).toFixed(1)}s)`);
for (const p of pairRows) console.log(`pair ${p.pair}: overlap@10=${p.overlap10.toFixed(1)}  (${p.queries.join("  |  ")})`);

// ---- gate vs the reference run ----
let reference = null;
try {
  reference = JSON.parse(await readFile(args.compare, "utf8"));
} catch {
  console.log(`\n(no reference run at ${args.compare}: gate skipped)`);
}
const regressions = [];
if (reference) {
  if (Boolean(reference.rewrites) !== args.rewrites) {
    console.log(`\n⚠ reference was run ${reference.rewrites ? "WITH" : "WITHOUT"} rewrites, this run ${args.rewrites ? "with" : "without"}: not like for like`);
  }
  console.log(`\n=== GATE vs ${relative(root, args.compare)} (${reference.generated_at ?? "?"}; Δ = now − ref) ===`);
  const triple = (now, ref) => (ref === undefined ? `${now.toFixed(4)} (new)` : `${now.toFixed(4)}/${ref.toFixed(4)}/${now - ref >= 0 ? "+" : ""}${(now - ref).toFixed(4)}`);
  const rows = [];
  for (const cls of classes) {
    const now = byClass[cls];
    const ref = reference.by_class?.[cls];
    rows.push([cls, triple(now.recall10, ref?.recall10), triple(now.mrr10, ref?.mrr10), triple(now.ndcg10, ref?.ndcg10)]);
    if (ref && now.recall10 < ref.recall10 - CLASS_REGRESSION_TOLERANCE) {
      regressions.push(`${cls}: recall@10 ${now.recall10} vs ${ref.recall10} (Δ ${(now.recall10 - ref.recall10).toFixed(4)})`);
    }
  }
  printTable(["class", "recall@10 (now/ref/Δ)", "mrr@10 (now/ref/Δ)", "ndcg@10 (now/ref/Δ)"], rows);
  console.log(`\nGATE (no class recall@10 more than ${CLASS_REGRESSION_TOLERANCE} below the reference): ${regressions.length ? "FAIL ❌" : "PASS ✅"}`);
  for (const r of regressions) console.log(`  REGRESSION ${r}`);
}

// ---- write the snapshot (and optionally the baseline) ----
const snapshot = {
  generated_at: new Date().toISOString(),
  engine: args.engine,
  rewrites: args.rewrites,
  model: meta.model,
  rerank_model: "@cf/baai/bge-reranker-base",
  index_count: meta.count,
  vector_count: meta.vector_count,
  query_count: goldenQueries.length,
  classes_filter: onlyClasses ? [...onlyClasses] : null,
  gate: reference ? { compared_to: relative(root, args.compare), passed: regressions.length === 0, class_regressions: regressions } : null,
  overall,
  by_class: byClass,
  pairs: pairRows,
  broad_tail: broadTail,
  latency_ms: latency,
  per_query: perQuery,
};
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(snapshot, null, 2) + "\n");
console.log(`\nwrote ${relative(root, outPath)}`);
if (args.accept) {
  if (onlyClasses) throw new Error("--accept needs the full query set (drop --class)");
  if (!args.rewrites) throw new Error("--accept needs the production mode (drop --no-rewrites)");
  await writeFile(REFERENCE_PATH, JSON.stringify(snapshot, null, 2) + "\n");
  console.log(`wrote ${relative(root, REFERENCE_PATH)} (new reference)`);
}
process.exit(regressions.length ? 2 : 0);

function printTable(head, rows) {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)));
  const fmt = (r) => r.map((c, i) => String(c ?? "").padEnd(w[i])).join("  ").trimEnd();
  console.log(fmt(head));
  console.log(w.map((n) => "-".repeat(n)).join("  "));
  for (const r of rows) console.log(fmt(r));
}
