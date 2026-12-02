// Phase 2 bake-off: which vision model describes the archive's images best per dollar?
//
// Takes 40 photo posts (20 that the eval labels as visual answers + 20 random, fixed seed), sends each
// post's images + text to every candidate model with the production prompt (lib/media-enrich/schema.mjs)
// and records: valid-JSON rate, latency, tokens, cost (OpenRouter usage accounting), and the
// descriptions. Writes scripts/eval-runs/bakeoff/results.json + review.html (images next to each
// model's summary/keywords, for a by-eye check).
//
//   node scripts/media-bakeoff.mjs                    # all models, 40 posts
//   node scripts/media-bakeoff.mjs --n 10 --models google/gemma-4-31b-it:free
//   node scripts/media-bakeoff.mjs --models qwen/qwen3.7-flash --no-zdr --no-reasoning
//     (--no-zdr: a model with no zero-data-retention provider; --no-reasoning: a thinking model)

import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readRepoEnvLocal } from "./lib/autosync-config.mjs";
import { SYSTEM_PROMPT, imagesOf, normalizeDescription, userContent } from "./lib/media-enrich/schema.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const OUT_DIR = join(root, "scripts/eval-runs/bakeoff");
const DEFAULT_MODELS = [
  "anthropic/claude-haiku-5.5",
  "google/gemini-3.1-flash-lite",
  "nvidia/nemotron-3.5-super-vl:free",
  "google/gemma-4-31b-it:free",
];

const { values: args } = parseArgs({
  options: { n: { type: "string", default: "40" }, models: { type: "string" }, concurrency: { type: "string", default: "4" }, zdr: { type: "boolean", default: true }, reasoning: { type: "boolean", default: true } },
  allowNegative: true,
});
const models = args.models ? args.models.split(",").map((s) => s.trim()) : DEFAULT_MODELS;
const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY not set (env or .env.local)");

// ---- sample ----
const posts = JSON.parse(await readFile(join(root, "public/data/all-bookmarks.json"), "utf8")).tweets;
const queries = JSON.parse(await readFile(join(root, "scripts/eval-queries.json"), "utf8"));
const visualIds = new Set(queries.filter((q) => q.class === "visual").flatMap((q) => q.relevant.map((r) => r.id)));
const withPhotos = posts.filter((p) => p.media?.some((m) => m.type === "photo"));
let seed = 20261201;
const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
const shuffle = (xs) => xs.map((x) => [rand(), x]).sort((a, b) => a[0] - b[0]).map(([, x]) => x);
const n = Number(args.n);
const visual = shuffle(withPhotos.filter((p) => visualIds.has(String(p.id)))).slice(0, Math.ceil(n / 2));
const rest = shuffle(withPhotos.filter((p) => !visualIds.has(String(p.id)))).slice(0, n - visual.length);
const sample = [...visual, ...rest];
console.log(`${sample.length} posts (${visual.length} visual-labeled), ${models.length} models`);

// ---- images → data URLs (fetched once, shared by all models) ----
const images = new Map();
await Promise.all(
  sample.map(async (p) => {
    const urls = [];
    for (const url of imagesOf(p)) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) continue;
        const type = res.headers.get("content-type") ?? "image/jpeg";
        urls.push({ src: url, data: `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}` });
      } catch {
        /* skip a dead image */
      }
    }
    images.set(String(p.id), urls);
  }),
);

async function describe(model, post) {
  const started = Date.now();
  const body = {
    model,
    temperature: 0,
    max_tokens: model.endsWith(":free") ? 3000 : 900,
    response_format: { type: "json_object" },
    usage: { include: true },
    messages: [
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: userContent(post, images.get(String(post.id)).map((i) => i.data)) },
    ],
    // Zero data retention on paid routes; free routes generally have no ZDR provider.
    // --no-reasoning: thinking models otherwise spend the whole max_tokens on reasoning, empty answer.
    ...(args.reasoning ? {} : { reasoning: { enabled: false } }),
    // --no-zdr allows providers that may retain data (posts are public, but say so in the decision).
    ...(model.endsWith(":free") || !args.zdr ? {} : { provider: { zdr: true } }),
  };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120_000),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        if ((res.status === 429 || res.status >= 500) && attempt < 3) {
          await new Promise((r) => setTimeout(r, 4000 * attempt));
          continue;
        }
        return { ok: false, error: `${res.status} ${JSON.stringify(data?.error ?? data).slice(0, 160)}`, ms: Date.now() - started };
      }
      const raw = data.choices?.[0]?.message?.content ?? "";
      const description = normalizeDescription(raw);
      return {
        ok: Boolean(description),
        description,
        raw: description ? undefined : String(raw).slice(0, 300),
        ms: Date.now() - started,
        usage: { prompt: data.usage?.prompt_tokens ?? 0, completion: data.usage?.completion_tokens ?? 0, cost: data.usage?.cost ?? 0 },
        provider: data.provider,
      };
    } catch (err) {
      if (attempt === 3) return { ok: false, error: String(err), ms: Date.now() - started };
    }
  }
}

const results = {};
for (const model of models) {
  results[model] = new Array(sample.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Number(args.concurrency) }, async () => {
      while (next < sample.length) {
        const i = next++;
        results[model][i] = { id: String(sample[i].id), ...(await describe(model, sample[i])) };
      }
    }),
  );
  const rows = results[model];
  const ok = rows.filter((r) => r.ok);
  const cost = rows.reduce((s, r) => s + (r.usage?.cost ?? 0), 0);
  const ms = ok.map((r) => r.ms).sort((a, b) => a - b);
  console.log(
    `${model.padEnd(40)} ok ${ok.length}/${rows.length}  cost $${cost.toFixed(4)} ($${((cost / Math.max(ok.length, 1)) * 1000).toFixed(2)}/1k posts)  p50 ${ms[Math.floor(ms.length / 2)] ?? "-"}ms  ` +
      `avg in/out ${Math.round(mean(ok.map((r) => r.usage.prompt)))}/${Math.round(mean(ok.map((r) => r.usage.completion)))} tok` +
      (rows.find((r) => !r.ok) ? `  first error: ${rows.find((r) => !r.ok).error ?? rows.find((r) => !r.ok).raw}` : ""),
  );
}

function mean(xs) {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

await mkdir(OUT_DIR, { recursive: true });
await writeFile(join(OUT_DIR, "results.json"), JSON.stringify({ models, sample: sample.map((p) => String(p.id)), results }, null, 2));

// ---- review page ----
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const cards = sample
  .map((p, i) => {
    const imgs = images.get(String(p.id)).map((im) => `<img src="${esc(im.src)}" loading="lazy">`).join("");
    const cols = models
      .map((m) => {
        const r = results[m][i];
        const d = r?.description;
        return `<div class="m"><h4>${esc(m)}</h4>${
          d
            ? `<p>${esc(d.summary)}</p><p class="k">${esc([...d.ui_type, ...d.visual_style].join(" · "))}</p><p class="k">🎨 ${esc(d.palette.join(", "))} · 🔤 ${esc(d.typography.join(", "))}</p><p class="k">📦 ${esc(d.products_visible.map((x) => x.name).join(", "))}</p><p class="k">🔑 ${esc(d.keywords.join(", "))}</p><p class="k">📝 ${esc(d.visible_text)}</p>`
            : `<p class="err">${esc(r?.error ?? r?.raw ?? "no result")}</p>`
        }</div>`;
      })
      .join("");
    return `<section><div class="post"><b>@${esc(p.author?.handle)}</b> ${esc(p.text?.slice(0, 280))}${visualIds.has(String(p.id)) ? " <i>(visual label)</i>" : ""}<div class="imgs">${imgs}</div></div><div class="cols">${cols}</div></section>`;
  })
  .join("\n");
await writeFile(
  join(OUT_DIR, "review.html"),
  `<!doctype html><meta charset="utf-8"><title>Media bake-off</title><style>
body{font:14px/1.45 system-ui;margin:16px;background:#fafafa;color:#111}section{background:#fff;border:1px solid #ddd;border-radius:8px;padding:12px;margin:0 0 16px}
.imgs img{max-height:220px;max-width:48%;margin:6px 6px 0 0;border-radius:4px}.cols{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px;margin-top:10px}
.m{border-top:2px solid #eee;padding-top:6px}h4{margin:0 0 4px;font-size:12px;color:#555}.k{font-size:12px;color:#444;margin:2px 0}.err{color:#b00}</style>
<h1>Media bake-off (${sample.length} posts)</h1>${cards}`,
);
console.log(`\nwrote ${join(OUT_DIR, "results.json")}\nwrote ${join(OUT_DIR, "review.html")}`);
