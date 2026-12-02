// Propose relevance labels for new golden queries (scripts/eval-drafts.json → scripts/eval-queries.json).
//
// For each draft it pools candidates from TWO sources, so the labels aren't just "whatever search
// already finds":
//   1. the live pipeline's top 40 (production mode: LLM translation + rewrites)
//   2. archive posts containing the draft's `terms` (plain substring match on text/article/thread/quote)
// then an LLM judge (OpenRouter, the app's chat model) grades each candidate against the draft's
// `intent`: 2 = a searcher would want this post, 1 = related, 0 = not. Grade-2 posts become `relevant`
// (best 8, judged order). Handle drafts need no judge: `relevant_author` + the author's 3 newest posts.
//
//   node scripts/eval-label.mjs                 # judge every draft → scripts/eval-runs/label-proposals.json
//                                               #   + a review list in scripts/eval-runs/label-review.md
//   node scripts/eval-label.mjs --only "karpathy,dashboard design"
//   node scripts/eval-label.mjs --merge         # append the proposals to eval-queries.json (skips
//                                               #   queries already there and drafts with no grade-2 post)
//
// The judge reads post TEXT only (no images, no video): visual / video-speech labels are re-done after
// media enrichment (Phase 2). Review the list before --merge.

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readRepoEnvLocal } from "./lib/autosync-config.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const DRAFTS_PATH = join(root, "scripts/eval-drafts.json");
const QUERIES_PATH = join(root, "scripts/eval-queries.json");
const RUNS_DIR = join(root, "scripts/eval-runs");
const PROPOSALS_PATH = join(RUNS_DIR, "label-proposals.json");
const REVIEW_PATH = join(RUNS_DIR, "label-review.md");
const REWRITES_CACHE_PATH = join(root, "scripts/eval-rewrites-cache.json");

const JUDGE_MODEL = "deepseek/deepseek-v4.1-flash-1017";
const SEARCH_POOL = 40;
const TERM_POOL = 30;
const MAX_RELEVANT = 8;
const SNIPPET_CHARS = 600;

const { values: args } = parseArgs({
  options: {
    only: { type: "string" },
    merge: { type: "boolean", default: false },
    concurrency: { type: "string", default: "4" },
    // Re-label queries of this class that are already in eval-queries.json (from their drafts), e.g.
    // "visual" once the image descriptions exist; --merge then REPLACES their relevant[].
    relabel: { type: "string" },
    // A second index (folder with the 4 search files) whose top 40 also joins the pool, e.g. the
    // same data built WITHOUT media, so labels don't favor one index variant.
    "extra-data": { type: "string" },
  },
});

const [drafts, queries] = await Promise.all([
  readFile(DRAFTS_PATH, "utf8").then(JSON.parse),
  readFile(QUERIES_PATH, "utf8").then(JSON.parse),
]);
const existing = new Set(queries.map((q) => q.query.toLowerCase()));

if (args.merge) {
  const proposals = JSON.parse(await readFile(PROPOSALS_PATH, "utf8"));
  let added = 0;
  const skipped = [];
  let replaced = 0;
  for (const p of proposals) {
    if (existing.has(p.query.toLowerCase())) {
      // A re-label: swap in the new relevant[] (only for the class that was re-labeled).
      const q = queries.find((x) => x.query.toLowerCase() === p.query.toLowerCase());
      if (p.relabeled && p.relevant.length && q) {
        q.relevant = p.relevant;
        replaced += 1;
      }
      continue;
    }
    if (!p.relevant.length) {
      skipped.push(p.query);
      continue;
    }
    const { query, class: cls, precision, pair, relevant_author, relevant } = p;
    queries.push({ query, class: cls, precision, ...(pair ? { pair } : {}), ...(relevant_author ? { relevant_author } : {}), relevant });
    existing.add(query.toLowerCase());
    added += 1;
  }
  // A pair is only valid with both halves present.
  const pairCounts = new Map();
  for (const q of queries) if (q.pair) pairCounts.set(q.pair, (pairCounts.get(q.pair) ?? 0) + 1);
  const final = queries.filter((q) => !q.pair || pairCounts.get(q.pair) === 2);
  await writeFile(QUERIES_PATH, JSON.stringify(final, null, 2) + "\n");
  console.log(`merged ${added} queries, re-labeled ${replaced} (${final.length} total); dropped ${queries.length - final.length} half-pairs`);
  if (skipped.length) console.log(`no grade-2 post, not merged: ${skipped.join(" | ")}`);
  process.exit(0);
}

const only = args.only ? new Set(args.only.split(",").map((s) => s.trim().toLowerCase())) : null;
const todo = drafts
  .filter((d) => (args.relabel ? d.class === args.relabel && existing.has(d.query.toLowerCase()) : !existing.has(d.query.toLowerCase())))
  .filter((d) => !only || only.has(d.query.toLowerCase()))
  .map((d) => (args.relabel ? { ...d, relabeled: true } : d));
console.log(`${todo.length} drafts to label`);

const archive = JSON.parse(await readFile(join(root, "public/data/all-bookmarks.json"), "utf8"));
const posts = archive.tweets;
const byId = new Map(posts.map((p) => [String(p.id), p]));
const handleOf = (p) => String(p.author?.handle ?? "").toLowerCase();
const fullText = (p) =>
  [
    p.text,
    p.article?.title,
    p.article?.markdown?.slice(0, 2000),
    p.quoted?.text,
    ...(p.thread ?? []).map((t) => t.text),
    ...((d) => (d ? [d.summary, (d.keywords ?? []).join(" "), d.visible_text] : []))(mediaSidecar[p.id]?.d),
  ]
    .filter(Boolean)
    .join("\n")
    .toLowerCase();

const { createLocalEngine, queryRewriter } = await import("./lib/local-search-engine.mjs");
const engine = await createLocalEngine();
const extraEngine = args["extra-data"] ? await createLocalEngine({ dataDir: args["extra-data"] }) : null;
const expand = await queryRewriter();
const rewritesCache = existsSync(REWRITES_CACHE_PATH) ? JSON.parse(await readFile(REWRITES_CACHE_PATH, "utf8")) : {};

const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY not set (env or .env.local)");

// What the post's images/video show (scripts/enrich-media.mjs, enrich-video.mjs), so the judge can
// grade a post that answers a query only through its image — not just its text.
const mediaSidecar = existsSync(join(root, "public/data/media-enrich.json"))
  ? JSON.parse(await readFile(join(root, "public/data/media-enrich.json"), "utf8")).items ?? {}
  : {};
function imageNote(p) {
  const d = mediaSidecar[p.id]?.d;
  if (!d) return "";
  const products = (d.products_visible ?? []).map((x) => x.name).join(", ");
  return `IMAGE SHOWS: ${d.summary}${products ? ` Visible: ${products}.` : ""}${d.visible_text ? ` Text in image: ${d.visible_text.slice(0, 160)}` : ""}`;
}

function describe(p) {
  const media = [...new Set((p.media ?? []).map((m) => m.type))].join("+") || "none";
  const body = [
    p.article?.title ? `ARTICLE: ${p.article.title}` : "",
    imageNote(p),
    p.text,
    p.quoted?.text ? `QUOTING: ${p.quoted.text}` : "",
    p.thread?.length ? `THREAD: ${p.thread.map((t) => t.text).join(" / ")}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .replace(/\s+/g, " ")
    .slice(0, SNIPPET_CHARS);
  return `[${p.id}] @${handleOf(p)} (${String(p.createdAtISO ?? "").slice(0, 10)}, media: ${media}) ${body}`;
}

async function judge(draft, candidates) {
  const system = [
    "You label search relevance for an evaluation set over a personal archive of X (Twitter) bookmarks about AI, coding tools and design.",
    "Grade every candidate post for the query and its intent:",
    "2 = a person searching this would clearly want this post (it is squarely about the intent);",
    "1 = related or partially useful; 0 = not relevant.",
    "Be strict with 2. Judge only from the text given (you cannot see images or videos).",
    'Answer with JSON only: {"grades":[{"id":"<id>","grade":0|1|2,"why":"<max 12 words>"}]} covering every candidate.',
  ].join(" ");
  const user = `QUERY: ${draft.query}\nINTENT: ${draft.intent}\n\nCANDIDATES:\n${candidates.map(describe).join("\n")}`;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({
          model: JUDGE_MODEL,
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
        }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`OpenRouter ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const data = await res.json();
      const content = data.choices?.[0]?.message?.content ?? "";
      const parsed = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
      return { grades: parsed.grades ?? [], usage: data.usage };
    } catch (err) {
      if (attempt === 3) throw err;
    }
  }
}

async function label(draft) {
  if (draft.relevant_author) {
    const mine = posts
      .filter((p) => handleOf(p) === draft.relevant_author.toLowerCase())
      .sort((a, b) => String(b.createdAtISO).localeCompare(String(a.createdAtISO)))
      .slice(0, 3);
    return {
      ...draft,
      relevant: mine.map((p) => ({ id: String(p.id), note: `author @${handleOf(p)}: "${p.text.replace(/\s+/g, " ").slice(0, 90)}"` })),
      review: [],
    };
  }
  let expansion = draft.precision === "broad" ? rewritesCache[draft.query] : undefined;
  if (draft.precision === "broad" && !expansion) {
    expansion = await expand(draft.query);
    rewritesCache[draft.query] = expansion;
  }
  const ranked = await engine.search({
    query: draft.query,
    precision: draft.precision,
    translation: expansion?.translation ?? undefined,
    rewrites: expansion?.rewrites,
    limit: SEARCH_POOL,
  });
  if (extraEngine) {
    const extra = await extraEngine.search({
      query: draft.query,
      precision: draft.precision,
      translation: expansion?.translation ?? undefined,
      rewrites: expansion?.rewrites,
      limit: SEARCH_POOL,
    });
    const seen = new Set(ranked.map((r) => r.id));
    for (const r of extra) if (!seen.has(r.id)) ranked.push(r); // after the main index's ranks
  }
  const terms = (draft.terms ?? []).map((t) => t.toLowerCase());
  const termHits = terms.length
    ? posts
        .map((p) => {
          const text = fullText(p);
          return { p, hits: terms.filter((t) => text.includes(t)).length };
        })
        .filter((x) => x.hits > 0)
        .sort((a, b) => b.hits - a.hits || (b.p.metrics?.bookmarks ?? 0) - (a.p.metrics?.bookmarks ?? 0))
        .slice(0, TERM_POOL)
        .map((x) => String(x.p.id))
    : [];
  const pool = [...new Set([...ranked.map((r) => r.id), ...termHits])].map((id) => byId.get(id)).filter(Boolean);
  const { grades, usage } = await judge(draft, pool);
  const gradeOf = new Map(grades.map((g) => [String(g.id), g]));
  const rankOf = new Map(ranked.map((r, i) => [r.id, i + 1]));
  const strong = pool.filter((p) => gradeOf.get(String(p.id))?.grade === 2);
  // Prefer the posts search already ranks (stable labels), then the term-only finds.
  strong.sort((a, b) => (rankOf.get(String(a.id)) ?? 999) - (rankOf.get(String(b.id)) ?? 999));
  const relevant = strong.slice(0, MAX_RELEVANT).map((p) => ({
    id: String(p.id),
    note: `@${handleOf(p)}: "${p.text.replace(/\s+/g, " ").slice(0, 90)}" (${gradeOf.get(String(p.id))?.why ?? ""})`,
  }));
  const review = pool
    .filter((p) => (gradeOf.get(String(p.id))?.grade ?? 0) >= 1)
    .map((p) => ({ id: String(p.id), grade: gradeOf.get(String(p.id)).grade, searchRank: rankOf.get(String(p.id)) ?? null, why: gradeOf.get(String(p.id)).why, text: `@${handleOf(p)} ${p.text.replace(/\s+/g, " ").slice(0, 120)}` }));
  return { ...draft, relevant, review, pool: pool.length, strongCount: strong.length, usage };
}

const results = new Array(todo.length);
let next = 0;
let done = 0;
await Promise.all(
  Array.from({ length: Math.min(Number(args.concurrency) || 1, todo.length) }, async () => {
    while (next < todo.length) {
      const i = next++;
      try {
        results[i] = await label(todo[i]);
      } catch (err) {
        results[i] = { ...todo[i], relevant: [], review: [], error: String(err) };
      }
      done += 1;
      const r = results[i];
      console.log(`[${done}/${todo.length}] ${r.class} "${r.query}" → ${r.relevant.length} relevant${r.strongCount > MAX_RELEVANT ? ` (of ${r.strongCount})` : ""}${r.error ? ` ERROR ${r.error}` : ""}`);
    }
  }),
);

await writeFile(REWRITES_CACHE_PATH, JSON.stringify(rewritesCache, null, 2) + "\n");
await mkdir(RUNS_DIR, { recursive: true });
const previous = existsSync(PROPOSALS_PATH) && only ? JSON.parse(await readFile(PROPOSALS_PATH, "utf8")) : [];
const merged = [...previous.filter((p) => !results.some((r) => r.query === p.query)), ...results];
await writeFile(PROPOSALS_PATH, JSON.stringify(merged, null, 2) + "\n");

const lines = ["# Eval label proposals", ""];
for (const r of merged) {
  lines.push(`## ${r.query}  _(${r.class}${r.pair ? `, pair ${r.pair}` : ""})_`);
  if (r.error) lines.push(`ERROR: ${r.error}`);
  for (const x of r.relevant) lines.push(`- ✅ ${x.id} ${x.note}`);
  for (const x of (r.review ?? []).filter((x) => x.grade === 1).slice(0, 5)) lines.push(`- ➖ ${x.id} (search #${x.searchRank ?? "–"}) ${x.text} — ${x.why}`);
  lines.push("");
}
await writeFile(REVIEW_PATH, lines.join("\n"));
const tokens = results.reduce((s, r) => s + (r.usage?.prompt_tokens ?? 0) + (r.usage?.completion_tokens ?? 0), 0);
console.log(`\nwrote ${PROPOSALS_PATH}\nwrote ${REVIEW_PATH}\njudge tokens: ${tokens}`);
