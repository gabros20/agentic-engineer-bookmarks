// Rank the bake-off models (scripts/media-bakeoff.mjs runs) on two blind measures:
//
// 1. FINDABILITY: the goal of the descriptions. Each model's 40 descriptions are embedded with the
//    production embedder (bge-m3 via the Worker's /ai relay, free) as a description-only index (no post
//    text, so only what the model added counts). For every eval query whose labeled post is in the
//    sample, we take the rank of that post among the 40. Reported as MRR and hit@1/hit@3; a missing
//    description ranks last.
// 2. ACCURACY: a vision judge (not one of the candidates) sees the images + post text and the
//    anonymized, shuffled descriptions, and scores each 1-5 for accuracy (everything stated is
//    visible/true) and specificity (concrete, searchable detail: visible text, products, UI type, style),
//    listing unsupported claims.
//
//   node scripts/media-bakeoff-score.mjs [--judge google/gemini-3-flash-preview] [--skip-judge]

import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readRepoEnvLocal } from "./lib/autosync-config.mjs";
import { relayAi } from "./lib/local-search-engine.mjs";
import { imagesOf } from "./lib/media-enrich/schema.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const DIR = join(root, "scripts/eval-runs/bakeoff");
const CANDIDATES = [
  { label: "Claude Haiku 5.5", file: "results-paid.json", model: "anthropic/claude-haiku-5.5" },
  { label: "Gemini 3.1 Flash-Lite", file: "results-paid.json", model: "google/gemini-3.1-flash-lite" },
  { label: "GPT-6 Luna", file: "results-cheap.json", model: "openai/gpt-6-luna" },
  { label: "Qwen 3.7 Flash (no reasoning, no ZDR)", file: "results-qwen.json", model: "qwen/qwen3.7-flash" },
  { label: "DeepSeek V4.1 Flash (no reasoning)", file: "results-noreason.json", model: "deepseek/deepseek-v4.1-flash-1017" },
  { label: "GLM-5.3 Flash (reasoning)", file: "results-cheap.json", model: "z-ai/glm-5.3-flash" },
  { label: "Nemotron 3.5 Super VL (free)", file: "results-nemotron.json", model: "nvidia/nemotron-3.5-super-vl:free" },
];

const { values: args } = parseArgs({
  options: { judge: { type: "string", default: "google/gemini-3-flash-preview" }, "skip-judge": { type: "boolean", default: false } },
});

// ---- load runs ----
let sample = null;
const runs = [];
for (const c of CANDIDATES) {
  const path = join(DIR, c.file);
  if (!existsSync(path)) {
    console.log(`(skip ${c.label}: ${c.file} missing)`);
    continue;
  }
  const data = JSON.parse(await readFile(path, "utf8"));
  const rows = data.results[c.model];
  if (!rows) continue;
  sample ??= data.sample;
  if (data.sample.join() !== sample.join()) throw new Error(`${c.file}: different sample`);
  const byId = new Map(rows.filter((r) => r?.ok).map((r) => [r.id, r]));
  const cost = rows.reduce((s, r) => s + (r?.usage?.cost ?? 0), 0);
  const ms = rows.filter((r) => r?.ok).map((r) => r.ms).sort((a, b) => a - b);
  runs.push({ ...c, byId, ok: byId.size, perK: (cost / Math.max(byId.size, 1)) * 1000, p50: ms[Math.floor(ms.length / 2)] ?? null });
}
const posts = new Map(JSON.parse(await readFile(join(root, "public/data/all-bookmarks.json"), "utf8")).tweets.map((p) => [String(p.id), p]));
const queries = JSON.parse(await readFile(join(root, "scripts/eval-queries.json"), "utf8"));

const docText = (d) =>
  [
    d.summary,
    [...d.ui_type, ...d.visual_style, ...d.design_patterns].join(", "),
    d.layout,
    d.palette.join(", "),
    d.typography.join(", "),
    d.products_visible.map((p) => p.name).join(", "),
    d.tool_purpose,
    d.problem_solved,
    d.visible_text,
    d.keywords.join(", "),
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 3500);

// ---- 1. findability ----
const ai = relayAi();
async function embedAll(texts) {
  const out = [];
  for (let i = 0; i < texts.length; i += 16) out.push(...(await ai.embed(texts.slice(i, i + 16))));
  return out;
}
const norm = (v) => {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
};
const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

const sampleSet = new Set(sample);
const pairs = queries.flatMap((q) => q.relevant.filter((r) => sampleSet.has(r.id)).map((r) => ({ query: q.query, cls: q.class, id: r.id })));
const queryTexts = [...new Set(pairs.map((p) => p.query))];
const queryVecs = new Map((await embedAll(queryTexts)).map((v, i) => [queryTexts[i], norm(v)]));
console.log(`findability: ${pairs.length} (query, post) pairs over ${queryTexts.length} queries`);

for (const run of runs) {
  const ids = sample.filter((id) => run.byId.has(id));
  const vecs = (await embedAll(ids.map((id) => docText(run.byId.get(id).description)))).map(norm);
  const docVec = new Map(ids.map((id, i) => [id, vecs[i]]));
  let rr = 0;
  let h1 = 0;
  let h3 = 0;
  for (const p of pairs) {
    const qv = queryVecs.get(p.query);
    if (!docVec.has(p.id)) continue; // rank "last": contributes 0
    const target = dot(qv, docVec.get(p.id));
    const rank = 1 + [...docVec.values()].filter((v) => dot(qv, v) > target).length;
    rr += 1 / rank;
    if (rank === 1) h1 += 1;
    if (rank <= 3) h3 += 1;
  }
  run.findability = { mrr: rr / pairs.length, hit1: h1 / pairs.length, hit3: h3 / pairs.length };
}

// ---- 2. accuracy judge ----
const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
let judgeCost = 0;
if (!args["skip-judge"]) {
  const JUDGE_SYSTEM = [
    "You audit image descriptions written by different AI models for a search index.",
    "You see a post's images + text, then several anonymized descriptions (A, B, C...).",
    "Score EACH description 1-5 on:",
    "accuracy: everything it states is actually visible or true (5 = nothing wrong; 1 = several false claims);",
    "specificity: concrete, searchable detail (visible text, product names, UI type, style, colors) vs vague generalities.",
    "List up to 3 unsupported or wrong claims per description (empty if none).",
    'Answer JSON only: {"scores":{"A":{"accuracy":n,"specificity":n,"errors":["..."]},...}}',
  ].join(" ");
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  const perRun = new Map(runs.map((r) => [r.label, { acc: [], spec: [], errors: 0 }]));
  let next = 0;
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      while (next < sample.length) {
        const id = sample[next++];
        const post = posts.get(id);
        const entrants = runs.filter((r) => r.byId.has(id)).map((r) => [rand(), r]).sort((a, b) => a[0] - b[0]).map(([, r]) => r);
        const letters = entrants.map((_, i) => String.fromCharCode(65 + i));
        const dataUrls = [];
        for (const url of imagesOf(post)) {
          const res = await fetch(url).catch(() => null);
          if (res?.ok) dataUrls.push(`data:${res.headers.get("content-type") ?? "image/jpeg"};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}`);
        }
        const descs = entrants.map((r, i) => `${letters[i]}: ${JSON.stringify(r.byId.get(id).description)}`).join("\n\n");
        const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
          body: JSON.stringify({
            model: args.judge,
            temperature: 0,
            response_format: { type: "json_object" },
            usage: { include: true },
            provider: { zdr: true },
            messages: [
              { role: "system", content: JUDGE_SYSTEM },
              {
                role: "user",
                content: [
                  { type: "text", text: `POST by @${post.author?.handle}: ${post.text}\n\nDESCRIPTIONS:\n${descs}` },
                  ...dataUrls.map((url) => ({ type: "image_url", image_url: { url } })),
                ],
              },
            ],
          }),
          signal: AbortSignal.timeout(180_000),
        }).catch((err) => ({ ok: false, statusText: String(err) }));
        if (!res.ok) {
          console.log(`judge failed on ${id}: ${res.status ?? ""} ${res.statusText ?? ""}`);
          continue;
        }
        const data = await res.json();
        judgeCost += data.usage?.cost ?? 0;
        const content = data.choices?.[0]?.message?.content ?? "";
        let scores;
        try {
          scores = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)).scores;
        } catch {
          console.log(`judge unparsable on ${id}`);
          continue;
        }
        entrants.forEach((r, i) => {
          const s = scores?.[letters[i]];
          if (!s) return;
          const agg = perRun.get(r.label);
          agg.acc.push(Number(s.accuracy) || 0);
          agg.spec.push(Number(s.specificity) || 0);
          agg.errors += Array.isArray(s.errors) ? s.errors.length : 0;
        });
      }
    }),
  );
  for (const r of runs) {
    const a = perRun.get(r.label);
    const mean = (xs) => (xs.length ? xs.reduce((x, y) => x + y, 0) / xs.length : 0);
    r.judge = { accuracy: mean(a.acc), specificity: mean(a.spec), errorsPerPost: a.errors / Math.max(a.acc.length, 1), judged: a.acc.length };
  }
}

// ---- rank: success rate × (findability MRR + judge quality) ----
for (const r of runs) {
  const quality = r.judge ? (r.judge.accuracy + r.judge.specificity) / 10 : 0; // 0..1
  r.score = (r.ok / sample.length) * (0.5 * r.findability.mrr + 0.5 * quality);
}
runs.sort((a, b) => b.score - a.score);
const fmt = (x, d = 2) => (x == null ? "–" : x.toFixed(d));
console.log(`\n| # | Model | Usable | Findability MRR | hit@1 | hit@3 | Accuracy /5 | Specificity /5 | Errors/post | $/1k posts | p50 | Score |`);
console.log(`|---|---|---|---|---|---|---|---|---|---|---|---|`);
runs.forEach((r, i) =>
  console.log(
    `| ${i + 1} | ${r.label} | ${r.ok}/${sample.length} | ${fmt(r.findability.mrr)} | ${fmt(r.findability.hit1)} | ${fmt(r.findability.hit3)} | ${fmt(r.judge?.accuracy)} | ${fmt(r.judge?.specificity)} | ${fmt(r.judge?.errorsPerPost)} | $${fmt(r.perK)} | ${r.p50 ? (r.p50 / 1000).toFixed(1) + "s" : "–"} | ${fmt(r.score, 3)} |`,
  ),
);
console.log(`\njudge: ${args["skip-judge"] ? "skipped" : `${args.judge}, cost $${judgeCost.toFixed(3)}`}`);
await writeFile(join(DIR, "scores.json"), JSON.stringify(runs.map(({ byId, ...r }) => r), null, 2));
