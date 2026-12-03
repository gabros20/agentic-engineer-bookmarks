// Describe the archive's images with a vision model so posts become findable by what they SHOW.
// Writes the sidecar public/data/media-enrich.json (scripts/lib/media-enrich/store.mjs); the index
// builders join it in (lunr `media`/`media_ocr` fields, an embedding chunk, a rerank excerpt).
//
// Model: DeepSeek V4.1 Flash, reasoning off, zero data retention (bake-off: docs/ENGINEERING-NOTES.md
// §14). One call per post: up to 4 images (photos, else the video/GIF thumbnail) + the post text.
// Newest posts first. Resumable: a post is skipped once described for the current prompt version and
// the same media; failures retry on later runs (3 attempts); deleted media is marked unavailable.
//
//   node scripts/enrich-media.mjs --dry-run            # what's pending + estimated cost
//   node scripts/enrich-media.mjs --limit 300          # the daily step (auto-sync)
//   node scripts/enrich-media.mjs --max-cost 4         # backfill, stops at $4 spent
//   node scripts/enrich-media.mjs --ids 123,456        # just these posts (re-describe)
//   node scripts/enrich-media.mjs --minutes 10         # time budget (the hourly backlog tick)
// Pausable: Ctrl-C/kill saves progress; `npm run autosync -- media pause` stops it at the next post;
// no network (asleep, offline) stops the run without spending any post's retry attempts.

import { appendFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { STATE_DIR, readRepoEnvLocal } from "./lib/autosync-config.mjs";
import { PROMPT_VERSION, SYSTEM_PROMPT, guardProducts, imagesOf, normalizeDescription, userContent } from "./lib/media-enrich/schema.mjs";
import { acquireLock, isNetworkError, isPaused, loadSidecar, mediaHash, needsWork, offlineGuard, runInBackgroundClass, saveOnSignal, saveSidecar } from "./lib/media-enrich/store.mjs";
import { toolPath } from "./lib/media-enrich/video.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ARCHIVE_PATH = join(root, "public/data/all-bookmarks.json");
const SIDECAR_PATH = join(root, "public/data/media-enrich.json");
const USAGE_LOG = join(STATE_DIR, "media-enrich-usage.jsonl");
const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1017";
const EST_COST_PER_POST = 0.0004; // bake-off: $0.40 / 1k posts
const SAVE_EVERY = 25;

const { values: args } = parseArgs({
  options: {
    limit: { type: "string" },
    "max-cost": { type: "string", default: "1" },
    concurrency: { type: "string", default: "4" },
    model: { type: "string", default: DEFAULT_MODEL },
    ids: { type: "string" },
    minutes: { type: "string" }, // time budget: no new posts after this many minutes
    "dry-run": { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});

runInBackgroundClass(); // a polite background job: efficiency cores, low-priority I/O
const posts = JSON.parse(await readFile(ARCHIVE_PATH, "utf8")).tweets;
const videoStageAvailable = ["ffmpeg", "parakeet-mlx"].every((tool) => toolPath(tool) !== tool);
if (!args["dry-run"]) acquireLock(SIDECAR_PATH); // before loading: we rewrite the file from memory
const sidecar = await loadSidecar(SIDECAR_PATH);
if (!args["dry-run"]) saveOnSignal(SIDECAR_PATH, sidecar);
const onlyIds = args.ids ? new Set(args.ids.split(",").map((s) => s.trim())) : null;

const pending = posts
  .filter((p) => (onlyIds ? onlyIds.has(String(p.id)) : true))
  .map((p) => ({ post: p, urls: imagesOf(p) }))
  .filter(({ urls }) => urls.length > 0)
  // Video posts belong to the video stage (frames + transcript), which runs right after and would
  // replace a thumbnail description: describing it here pays twice. Only without the video tools is
  // the thumbnail the description.
  .filter(({ post }) => onlyIds || !videoStageAvailable || !(post.media ?? []).some((m) => m.type === "video"))
  .filter(({ post, urls }) => onlyIds || needsWork(sidecar.items[post.id], PROMPT_VERSION, mediaHash(urls)))
  .sort((a, b) => String(b.post.createdAtISO).localeCompare(String(a.post.createdAtISO)));
const limit = args.limit ? Number(args.limit) : pending.length;
const todo = pending.slice(0, limit);
const described = Object.values(sidecar.items).filter((e) => e.d).length;

console.log(
  `media posts pending: ${pending.length} (described: ${described}); this run: ${todo.length}, est. $${(todo.length * EST_COST_PER_POST).toFixed(2)}, cap $${args["max-cost"]}`,
);
if (args["dry-run"] || !todo.length) process.exit(0);

const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY not set (env or .env.local)");

async function toDataUrl(url) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (res.status === 403 || res.status === 404) return { gone: true };
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const type = res.headers.get("content-type") ?? "image/jpeg";
      return { data: `data:${type};base64,${Buffer.from(await res.arrayBuffer()).toString("base64")}` };
    } catch (err) {
      if (attempt === 2) return { error: String(err) };
    }
  }
}

async function describe(post, dataUrls) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: args.model,
        temperature: 0,
        max_tokens: 1500, // 900 truncated the JSON of text-heavy screenshots ("unparsable answer")
        response_format: { type: "json_object" },
        reasoning: { enabled: false }, // else thinking models spend max_tokens on reasoning (§14)
        usage: { include: true },
        provider: { zdr: true },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: userContent(post, dataUrls) },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    }).catch((err) => ({ ok: false, status: 0, text: async () => String(err) }));
    if (res.ok) {
      const data = await res.json();
      const choice = data.choices?.[0];
      const description = normalizeDescription(choice?.message?.content ?? "");
      const why = choice?.finish_reason && choice.finish_reason !== "stop" ? ` (finish: ${choice.finish_reason})` : "";
      return { description, cost: data.usage?.cost ?? 0, error: description ? null : `unparsable answer${why}` };
    }
    const body = await res.text();
    // Account-level stops, not a problem with this post: end the run WITHOUT recording an attempt.
    if (res.status === 402) throw Object.assign(new Error("OpenRouter: out of credits (402)"), { fatal: true });
    if (res.status === 403 && /limit/i.test(body)) {
      throw Object.assign(new Error("OpenRouter: the API key's spending limit is reached (403) — raise it under Settings → API Keys"), { fatal: true });
    }
    if (res.status === 401) throw Object.assign(new Error("OpenRouter: API key rejected (401)"), { fatal: true });
    if (attempt === 3 || (res.status && res.status < 500 && res.status !== 429)) return { description: null, cost: 0, error: `${res.status} ${body.slice(0, 160)}` };
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}

const maxCost = Number(args["max-cost"]);
const started = Date.now();
let spent = 0;
let ok = 0;
let failed = 0;
let gone = 0;
let sinceSave = 0;
let stopped = null;
let next = 0;
const offline = offlineGuard();
const deadline = args.minutes ? started + Number(args.minutes) * 60_000 : Infinity;

await Promise.all(
  Array.from({ length: Math.max(1, Number(args.concurrency)) }, async () => {
    while (next < todo.length && !stopped) {
      if (spent >= maxCost) {
        stopped = `cost cap $${maxCost} reached`;
        break;
      }
      if (isPaused()) stopped = "paused";
      else if (Date.now() > deadline) stopped = `time budget ${args.minutes} min used`;
      if (stopped) break;
      const { post, urls } = todo[next++];
      const id = String(post.id);
      const hash = mediaHash(urls);
      const prev = sidecar.items[id];
      const images = await Promise.all(urls.map(toDataUrl));
      const dataUrls = images.filter((i) => i?.data).map((i) => i.data);
      const at = new Date().toISOString();
      // No network (asleep, offline): leave the post pending — don't spend one of its 3 attempts.
      if (!dataUrls.length && images.some((i) => isNetworkError(i?.error))) {
        if (offline.fail()) stopped = "offline";
        continue;
      }
      if (!dataUrls.length) {
        if (images.every((i) => i?.gone)) {
          sidecar.items[id] = { v: PROMPT_VERSION, media: hash, at, unavailable: true };
          gone += 1;
        } else {
          sidecar.items[id] = { v: PROMPT_VERSION, media: hash, at, error: images.find((i) => i?.error)?.error ?? "no image", attempts: (prev?.media === hash ? prev.attempts ?? 0 : 0) + 1 };
          failed += 1;
        }
      } else {
        let result;
        try {
          result = await describe(post, dataUrls);
        } catch (err) {
          if (err.fatal) {
            stopped = err.message;
            break;
          }
          result = { description: null, cost: 0, error: String(err) };
        }
        spent += result.cost;
        if (!result.description && isNetworkError(result.error)) {
          if (offline.fail()) stopped = "offline";
          continue;
        }
        offline.ok();
        if (result.description) {
          sidecar.items[id] = { v: PROMPT_VERSION, model: args.model, media: hash, at, d: guardProducts(result.description, post) };
          ok += 1;
        } else {
          sidecar.items[id] = { v: PROMPT_VERSION, media: hash, at, error: result.error, attempts: (prev?.media === hash ? prev.attempts ?? 0 : 0) + 1 };
          failed += 1;
        }
      }
      sinceSave += 1;
      if (sinceSave >= SAVE_EVERY) {
        sinceSave = 0;
        await saveSidecar(SIDECAR_PATH, sidecar);
        if (!args.quiet) {
          const done = ok + failed + gone;
          const rate = done / ((Date.now() - started) / 1000);
          console.log(`  ${done}/${todo.length}  ok ${ok}  failed ${failed}  gone ${gone}  $${spent.toFixed(3)}  ${rate.toFixed(1)}/s  eta ${Math.round((todo.length - done) / rate / 60)} min`);
        }
      }
    }
  }),
);
await saveSidecar(SIDECAR_PATH, sidecar);

const summary = { at: new Date().toISOString(), model: args.model, prompt: PROMPT_VERSION, ok, failed, gone, cost: Number(spent.toFixed(4)), seconds: Math.round((Date.now() - started) / 1000), stopped, pendingAfter: pending.length - ok - gone };
await mkdir(STATE_DIR, { recursive: true });
await appendFile(USAGE_LOG, JSON.stringify(summary) + "\n");
console.log(`done: ${ok} described, ${failed} failed, ${gone} unavailable, $${spent.toFixed(3)}${stopped ? ` (stopped: ${stopped})` : ""}; ${summary.pendingAfter} still pending`);
if (stopped && /credits|limit|rejected/.test(stopped)) process.exit(3);
