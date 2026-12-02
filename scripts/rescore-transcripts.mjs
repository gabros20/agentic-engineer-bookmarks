// One-off repair: score the video transcripts stored before confidence was recorded (2 Dec 2026) and
// drop the ones that aren't real speech — speech in a language parakeet doesn't know comes out as
// English-sounding nonsense (mean confidence 0.83–0.86 vs 0.98+ for real speech), and a few words over
// a minute of music isn't speech either (lib/media-enrich/video.mjs transcriptProblem).
// Re-fetches each video's audio and re-transcribes locally: no paid calls. Resumable (entries that got
// a `conf` are done), pausable and polite like the backfill (lock, background class, memory guard).
//
//   node scripts/rescore-transcripts.mjs [--dry-run]

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { acquireLock, isPaused, loadSidecar, runInBackgroundClass, saveOnSignal, saveSidecar, waitForMemory } from "./lib/media-enrich/store.mjs";
import { fetchAudio, fetchVideoInfo, run, speechKind, toolPath, transcriptChunks, transcriptProblem } from "./lib/media-enrich/video.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const SIDECAR_PATH = join(root, "public/data/media-enrich.json");
const MAX_AUDIO_SEC = 30 * 60;
const BATCH = 6;

const { values: args } = parseArgs({ options: { "dry-run": { type: "boolean", default: false } } });

runInBackgroundClass();
if (!args["dry-run"]) acquireLock(SIDECAR_PATH);
const sidecar = await loadSidecar(SIDECAR_PATH);
if (!args["dry-run"]) saveOnSignal(SIDECAR_PATH, sidecar);

// The `speech` label from the transcript outcome (videos described before speechKind existed).
let relabeled = 0;
for (const e of Object.values(sidecar.items)) {
  if (e.kind !== "video" || !e.d) continue;
  const speech = speechKind(Boolean(e.tr?.chunks?.length), e.trDropped);
  if (e.d.speech !== speech) {
    e.d.speech = speech;
    relabeled += 1;
  }
}
console.log(`speech labels fixed: ${relabeled}`);
if (relabeled && !args["dry-run"]) await saveSidecar(SIDECAR_PATH, sidecar);

const todo = Object.entries(sidecar.items).filter(([, e]) => e.tr?.chunks?.length && e.tr.conf === undefined);
console.log(`transcripts to score: ${todo.length}`);
if (args["dry-run"] || !todo.length) process.exit(0);

const PARAKEET = toolPath("parakeet-mlx");
const work = await mkdtemp(join(tmpdir(), "xb-rescore-"));
let kept = 0;
let dropped = 0;
let skipped = 0;

for (let i = 0; i < todo.length; i += BATCH) {
  if (isPaused()) {
    console.log("paused — run again to continue");
    break;
  }
  if (!(await waitForMemory(20, 10, (m) => console.log(`  ${m}`)))) {
    console.log("memory stayed tight — run again later");
    break;
  }
  const batch = todo.slice(i, i + BATCH);
  const wavs = [];
  for (const [id] of batch) {
    try {
      const info = await fetchVideoInfo(id);
      if (info.status !== "ok" || !info.mp4s[0]) {
        skipped += 1;
        continue;
      }
      const wav = join(work, `${id}.wav`);
      await fetchAudio(info.mp4s[0].url, wav, MAX_AUDIO_SEC);
      wavs.push([id, wav, Math.min(info.durationSec, MAX_AUDIO_SEC)]);
    } catch {
      skipped += 1; // a network blip: still unscored, the next run retries it
    }
  }
  if (wavs.length) {
    const out = join(work, `tr-${i}`);
    await run(PARAKEET, [...wavs.map(([, w]) => w), "--local-attention", "--output-format", "json", "--output-dir", out], 30 * 60_000);
    for (const [id, wav, dur] of wavs) {
      const entry = sidecar.items[id];
      let t = null;
      try {
        t = transcriptChunks(JSON.parse(await readFile(join(out, `${id}.json`), "utf8")));
      } catch {
        skipped += 1;
        continue;
      }
      const problem = transcriptProblem(t, dur);
      if (problem) {
        delete entry.tr;
        entry.trDropped = problem;
        if (entry.d) entry.d.spoken_topics = [];
        dropped += 1;
        console.log(`  dropped ${id}: ${problem}`);
      } else {
        entry.tr.conf = t.conf;
        kept += 1;
      }
      await rm(wav, { force: true });
    }
    await rm(out, { recursive: true, force: true });
  }
  await saveSidecar(SIDECAR_PATH, sidecar);
  console.log(`  ${Math.min(i + BATCH, todo.length)}/${todo.length}  kept ${kept}  dropped ${dropped}  skipped ${skipped}`);
}
await saveSidecar(SIDECAR_PATH, sidecar);
await rm(work, { recursive: true, force: true });
console.log(`done: kept ${kept}, dropped ${dropped}, skipped ${skipped}`);
