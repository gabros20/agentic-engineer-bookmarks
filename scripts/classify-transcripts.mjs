// One-off cleanup: drop video "transcripts" that are song lyrics, not someone talking.
//
// parakeet transcribes a promo's music bed as confidently as a narrator (lyrics scored 0.92–0.965,
// real speech 0.91–0.99, 2026-12), so confidence can't separate them. The video description's
// `speech: music` catches it for videos described after that field existed; this pass covers the
// rest with a cheap text-only check: 20 transcript openings per call to a small model, "talk" or
// "music". Music → the transcript is dropped (trDropped "music", no spoken topics). Checked entries are
// stamped `tr.kind`, so the pass is resumable and never re-asks. ~$0.01 for ~1.1k transcripts.
//
//   node scripts/classify-transcripts.mjs [--dry-run]

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readRepoEnvLocal } from "./lib/autosync-config.mjs";
import { acquireLock, loadSidecar, saveOnSignal, saveSidecar } from "./lib/media-enrich/store.mjs";
import { normalizeSpeechLabels } from "./lib/media-enrich/video.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SIDECAR_PATH = join(root, "public/data/media-enrich.json");
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const PER_CALL = 20;
const EXCERPT = 400;

const { values: args } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });
if (!args["dry-run"]) acquireLock(SIDECAR_PATH);
const sidecar = await loadSidecar(SIDECAR_PATH);
if (!args["dry-run"]) saveOnSignal(SIDECAR_PATH, sidecar);

// Already decided: described with the speech field ("talk" from a kept transcript after the music
// check existed), or stamped by this pass.
const todo = Object.entries(sidecar.items).filter(([, e]) => e.tr?.chunks?.length && !e.tr.kind);
console.log(`transcripts to check: ${todo.length}`);
if (args["dry-run"] || !todo.length) process.exit(0);

const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
const SYSTEM = [
  "You get the opening of automatic transcripts of short videos from X posts (tech products, AI, design).",
  'For each, answer "talk" if a person is speaking (narration, demo voice-over, talk, interview, dialogue)',
  'or "music" if it is song lyrics / a music track (rhymes, repeated hooks, chorus, nothing about the product).',
  'Reply JSON only: {"kinds": {"<id>": "talk" | "music", ...}} covering every id.',
].join(" ");

let spent = 0;
let music = 0;
for (let i = 0; i < todo.length; i += PER_CALL) {
  const batch = todo.slice(i, i + PER_CALL);
  const lines = batch.map(([id, e]) => `[${id}] ${e.tr.chunks.map((c) => c[1]).join(" ").slice(0, EXCERPT)}`);
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: MODEL,
      temperature: 0,
      response_format: { type: "json_object" },
      reasoning: { enabled: false },
      usage: { include: true },
      provider: { zdr: true },
      messages: [
        { role: "system", content: SYSTEM },
        { role: "user", content: lines.join("\n\n") },
      ],
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) {
    console.log(`call failed (${res.status}) — stopping; run again to continue`);
    break;
  }
  const data = await res.json();
  spent += data.usage?.cost ?? 0;
  let kinds = {};
  try {
    const content = data.choices?.[0]?.message?.content ?? "";
    kinds = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1)).kinds ?? {};
  } catch {
    continue; // unparsable: these stay unchecked, the next run asks again
  }
  for (const [id, e] of batch) {
    const kind = kinds[id];
    if (kind !== "talk" && kind !== "music") continue;
    if (kind === "music") {
      console.log(`  music: ${id} ${JSON.stringify(e.tr.chunks[0][1].slice(0, 70))}`);
      delete e.tr;
      e.trDropped = "music";
      if (e.d) e.d.spoken_topics = [];
      music += 1;
    } else {
      e.tr.kind = "talk";
    }
  }
  await saveSidecar(SIDECAR_PATH, sidecar);
}
normalizeSpeechLabels(sidecar.items);
await saveSidecar(SIDECAR_PATH, sidecar);
console.log(`done: ${music} music transcripts dropped of ${todo.length}, $${spent.toFixed(4)}`);
