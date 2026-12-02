// Make the archive's videos searchable by what is SHOWN and SAID in them. For each video post:
//   1. X's embed endpoint → the stream list (mp4 renditions + an HLS master) and duration
//   2. the smallest audio-only HLS rendition → 16 kHz WAV (no audio track = a silent video)
//   3. FRAMES frames at 20…80% of the ~720p mp4 (seeking reads only small byte ranges)
//   4. parakeet-mlx (local, Apple Silicon, free) transcribes the batch's audio in one run
//   5. one vision call (DeepSeek V4.1 Flash, reasoning off, ZDR) on frames + post text + transcript
//      excerpt → the same description fields as images + spoken_topics
// Writes into the media sidecar (public/data/media-enrich.json): `d` (replacing the thumbnail-only
// image description), `kind: "video"`, and `tr` (the transcript in ~30 s chunks, `[[sec, text]]`),
// which the embedder turns into extra vectors. Nothing is kept on disk but the sidecar.
//
// Resumable and newest-first like scripts/enrich-media.mjs; a lock keeps it from running alongside
// the image stage. Needs ffmpeg + parakeet-mlx (`uv tool install parakeet-mlx`).
//
//   node scripts/enrich-video.mjs --dry-run
//   node scripts/enrich-video.mjs --limit 50 --max-cost 0.5
//   node scripts/enrich-video.mjs --ids 2035408306550792556
//   node scripts/enrich-video.mjs --minutes 40          # time budget (the hourly backlog tick)
// Pausable: Ctrl-C/kill saves progress; `npm run autosync -- media pause` stops it at the next batch;
// no network (asleep, offline) stops the run without spending any video's retry attempts.

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { appendFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { STATE_DIR, readRepoEnvLocal } from "./lib/autosync-config.mjs";
import { VIDEO_PROMPT_VERSION, VIDEO_SYSTEM_PROMPT, guardProducts, normalizeDescription, userContent } from "./lib/media-enrich/schema.mjs";
import { MAX_ATTEMPTS, acquireLock, isNetworkError, isPaused, loadSidecar, offlineGuard, runInBackgroundClass, saveOnSignal, saveSidecar, waitForMemory } from "./lib/media-enrich/store.mjs";
import { audioPlaylist, fetchAudio, fetchVideoInfo, frameSource, grabFrames, run, toolPath, normalizeSpeechLabels, speechKind, transcriptChunks, transcriptProblem } from "./lib/media-enrich/video.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const ARCHIVE_PATH = join(root, "public/data/all-bookmarks.json");
const SIDECAR_PATH = join(root, "public/data/media-enrich.json");
const USAGE_LOG = join(STATE_DIR, "media-enrich-usage.jsonl");
const MODEL = "deepseek/deepseek-v4.1-flash-1017";
const FRAMES = 3;
const MAX_AUDIO_SEC = 30 * 60; // a 3-hour livestream isn't worth 3 hours of audio: the first 30 min
const TRANSCRIPT_EXCERPT_CHARS = 2500; // what the vision call reads; the full transcript is stored
const BATCH = 24;
// Gentle on the laptop it runs on: parakeet-mlx gets a few files per run (short GPU bursts, so the
// window server isn't starved) with local attention (bounded memory on long talks).
const TRANSCRIBE_CHUNK = 6;

const { values: args } = parseArgs({
  options: {
    limit: { type: "string" },
    "max-cost": { type: "string", default: "1" },
    fetchers: { type: "string", default: "6" },
    describers: { type: "string", default: "4" },
    ids: { type: "string" },
    minutes: { type: "string" }, // time budget: no new batch after this many minutes
    "dry-run": { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});

runInBackgroundClass(); // first: ffmpeg + parakeet-mlx inherit it (efficiency cores, low-priority I/O)
const posts = JSON.parse(await readFile(ARCHIVE_PATH, "utf8")).tweets;
if (!args["dry-run"]) acquireLock(SIDECAR_PATH);
const sidecar = await loadSidecar(SIDECAR_PATH);
if (!args["dry-run"]) saveOnSignal(SIDECAR_PATH, sidecar);
// Cheap consistency pass while we hold the lock: older entries' speech labels (see speechKind).
if (!args["dry-run"] && normalizeSpeechLabels(sidecar.items)) await saveSidecar(SIDECAR_PATH, sidecar);
const onlyIds = args.ids ? new Set(args.ids.split(",").map((s) => s.trim())) : null;

const isVideo = (p) => (p.media ?? []).some((m) => m.type === "video");
const needsVideo = (entry) => {
  if (!entry || entry.v !== VIDEO_PROMPT_VERSION) return true;
  if (entry.d || entry.unavailable) return false;
  return (entry.attempts ?? 0) < MAX_ATTEMPTS;
};
const pending = posts
  .filter((p) => isVideo(p) && (onlyIds ? onlyIds.has(String(p.id)) : needsVideo(sidecar.items[p.id])))
  .sort((a, b) => String(b.createdAtISO).localeCompare(String(a.createdAtISO)));
const todo = pending.slice(0, args.limit ? Number(args.limit) : pending.length);
const hours = todo.reduce((s, p) => s + ((p.media ?? []).find((m) => m.type === "video")?.durationMs ?? 0), 0) / 3.6e6;
console.log(`video posts pending: ${pending.length}; this run: ${todo.length} (~${hours.toFixed(1)} h of video), cap $${args["max-cost"]}`);
if (args["dry-run"] || !todo.length) process.exit(0);

const apiKey = process.env.OPENROUTER_API_KEY ?? readRepoEnvLocal().OPENROUTER_API_KEY;
if (!apiKey) throw new Error("OPENROUTER_API_KEY not set (env or .env.local)");
const PARAKEET = toolPath("parakeet-mlx");
const probe = await run(PARAKEET, ["--version"], 30_000);
if (probe.code !== 0) throw new Error("parakeet-mlx not found: uv tool install parakeet-mlx");

const work = await mkdtemp(join(tmpdir(), "xb-video-"));
process.once("exit", () => void rm(work, { recursive: true, force: true }));

/** Bounded-concurrency map that keeps order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

// The embed endpoint is X's: keep it to ~2 requests/s across all fetchers.
let lastSyndication = 0;
async function politeVideoInfo(id) {
  const wait = lastSyndication + 500 - Date.now();
  lastSyndication = Math.max(Date.now(), lastSyndication + 500);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  return fetchVideoInfo(id);
}

async function prepare(post) {
  const id = String(post.id);
  const info = await politeVideoInfo(id);
  if (info.status !== "ok") return { post, status: info.status };
  const [audioUrl, frames] = await Promise.all([
    audioPlaylist(info.master),
    (async () => {
      const src = frameSource(info.mp4s);
      return src ? grabFrames(src.url, info.durationSec, join(work, id), FRAMES) : [];
    })(),
  ]);
  let wav = null;
  if (audioUrl) {
    wav = join(work, `${id}.wav`);
    // The smallest mp4 is one fast download (~10× quicker than ffmpeg walking the audio-only HLS
    // segments one by one, which made long talks crawl); the HLS audio is the fallback.
    const smallest = info.mp4s[0]?.url;
    try {
      if (!smallest) throw new Error("no mp4");
      await fetchAudio(smallest, wav, MAX_AUDIO_SEC);
    } catch {
      await fetchAudio(audioUrl, wav, MAX_AUDIO_SEC);
    }
  }
  return { post, status: "ok", info, frames, wav, hasAudio: Boolean(audioUrl) };
}

async function transcribe(batch, outDir) {
  const wavs = batch.filter((b) => b.wav).map((b) => b.wav);
  if (!wavs.length) return;
  for (let i = 0; i < wavs.length; i += TRANSCRIBE_CHUNK) {
    const res = await run(
      PARAKEET,
      [...wavs.slice(i, i + TRANSCRIBE_CHUNK), "--local-attention", "--output-format", "json", "--output-dir", outDir],
      60 * 60_000,
    );
    if (res.code !== 0) console.log(`  parakeet-mlx exit ${res.code}: ${res.stderr.trim().split("\n").at(-1)}`);
  }
  for (const b of batch) {
    if (!b.wav) continue;
    try {
      const json = JSON.parse(await readFile(join(outDir, `${String(b.post.id)}.json`), "utf8"));
      b.transcript = transcriptChunks(json);
      // Not real speech (unknown language → nonsense, or a few words over music): treat as none.
      const problem = transcriptProblem(b.transcript, Math.min(b.info.durationSec, MAX_AUDIO_SEC));
      if (problem) {
        b.transcript = null;
        b.transcriptDropped = problem;
      }
    } catch {
      b.transcript = null; // a failed transcription: describe from frames alone, retry later
      b.transcriptFailed = true;
    }
  }
}

async function describe(b) {
  const dataUrls = [];
  for (const path of b.frames) dataUrls.push(`data:image/jpeg;base64,${(await readFile(path)).toString("base64")}`);
  if (!dataUrls.length) return { error: "no frames" };
  const content = userContent(b.post, dataUrls);
  const excerpt = b.transcript?.text?.slice(0, TRANSCRIPT_EXCERPT_CHARS);
  content[0].text += excerpt ? `\nSpoken in the video (transcript excerpt): ${excerpt}` : b.hasAudio ? "" : "\n(The video has no audio track.)";
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL,
        temperature: 0,
        max_tokens: 1500,
        response_format: { type: "json_object" },
        reasoning: { enabled: false },
        usage: { include: true },
        provider: { zdr: true },
        messages: [
          { role: "system", content: VIDEO_SYSTEM_PROMPT },
          { role: "user", content },
        ],
      }),
      signal: AbortSignal.timeout(120_000),
    }).catch((err) => ({ ok: false, status: 0, text: async () => String(err) }));
    if (res.ok) {
      const data = await res.json();
      const choice = data.choices?.[0];
      const d = normalizeDescription(choice?.message?.content ?? "");
      return { d, cost: data.usage?.cost ?? 0, error: d ? null : `unparsable answer (finish: ${choice?.finish_reason})` };
    }
    const body = await res.text();
    if (res.status === 402 || res.status === 401 || (res.status === 403 && /limit/i.test(body))) {
      throw Object.assign(new Error(`OpenRouter ${res.status}: ${body.slice(0, 120)}`), { fatal: true });
    }
    if (attempt === 3 || (res.status && res.status < 500 && res.status !== 429)) return { error: `${res.status} ${body.slice(0, 160)}`, cost: 0 };
    await new Promise((r) => setTimeout(r, 3000 * attempt));
  }
}

const maxCost = Number(args["max-cost"]);
const started = Date.now();
const stats = { ok: 0, failed: 0, gone: 0, silent: 0, audioHours: 0 };
let spent = 0;
let stopped = null;

// Pipelined: while one batch is transcribed (GPU) and described (API), the next one downloads.
const prepareBatch = (i) =>
  pool(todo.slice(i, i + BATCH), Number(args.fetchers), (post) =>
    prepare(post).catch((err) => ({ post, status: "error", error: String(err.message ?? err) })),
  );
const offline = offlineGuard();
const deadline = args.minutes ? started + Number(args.minutes) * 60_000 : Infinity;
let nextBatch = prepareBatch(0);
for (let i = 0; i < todo.length && !stopped; i += BATCH) {
  const batch = await nextBatch;
  if (spent >= maxCost) stopped = `cost cap $${maxCost} reached`;
  else if (isPaused()) stopped = "paused";
  else if (Date.now() > deadline) stopped = `time budget ${args.minutes} min used`;
  else if (!(await waitForMemory(20, 10, (m) => console.log(`  ${m}`)))) stopped = "memory stayed tight for 10 min";
  if (stopped) break;
  nextBatch = i + BATCH < todo.length ? prepareBatch(i + BATCH) : null;
  const trDir = join(work, `tr-${i}`);
  await transcribe(batch.filter((b) => b.status === "ok"), trDir);
  await pool(batch, Number(args.describers), async (b) => {
    const id = String(b.post.id);
    const prev = sidecar.items[id];
    const at = new Date().toISOString();
    const fail = (error) => {
      // Keep the thumbnail description meanwhile: a failed video attempt must not lose it.
      sidecar.items[id] = { ...(prev ?? {}), vError: error, vAttempts: (prev?.vAttempts ?? 0) + 1, at };
      // Out of attempts: mark it done for both stages (kind "video" also stops the image stage from
      // redoing it); its thumbnail description stays.
      if ((prev?.vAttempts ?? 0) + 1 >= MAX_ATTEMPTS) Object.assign(sidecar.items[id], { v: VIDEO_PROMPT_VERSION, kind: "video" });
      stats.failed += 1;
    };
    if (b.status === "gone") {
      sidecar.items[id] = { v: VIDEO_PROMPT_VERSION, kind: "video", at, unavailable: true };
      stats.gone += 1;
      return;
    }
    // No network (asleep, offline): leave it pending, don't spend one of its 3 attempts.
    const networkDown = () => {
      if (offline.fail()) stopped = "offline";
    };
    if (b.status !== "ok") return isNetworkError(b.error) ? networkDown() : fail(b.error ?? b.status);
    if (stopped) return;
    let r;
    try {
      r = await describe(b);
    } catch (err) {
      if (err.fatal) stopped = err.message;
      return;
    }
    spent += r.cost ?? 0;
    if (!r.d && isNetworkError(r.error)) return networkDown();
    offline.ok();
    if (!r.d) return fail(r.error);
    if (!b.hasAudio) stats.silent += 1;
    // No speech (silent, or music only: ~45% of videos with sound): the model sometimes "infers"
    // spoken topics from the frames — drop them, nothing was said.
    // The model heard a song, not a speaker: the "transcript" is lyrics — not what the post is about.
    if (r.d.speech === "music") {
      b.transcriptDropped = "music";
      b.transcript = null;
    }
    if (!b.transcript?.chunks?.length) r.d.spoken_topics = [];
    r.d.speech = speechKind(Boolean(b.transcript?.chunks?.length), b.transcriptDropped);
    stats.audioHours += Math.min(b.info.durationSec, MAX_AUDIO_SEC) / 3600;
    sidecar.items[id] = {
      v: VIDEO_PROMPT_VERSION,
      kind: "video",
      model: MODEL,
      at,
      d: guardProducts(r.d, b.post),
      ...(b.transcript?.chunks?.length ? { tr: { dur: Math.round(b.info.durationSec), conf: b.transcript.conf, chunks: b.transcript.chunks } } : {}),
      ...(b.transcriptDropped ? { trDropped: b.transcriptDropped } : {}),
      ...(b.transcriptFailed ? { trError: true } : {}),
    };
    stats.ok += 1;
  });
  await saveSidecar(SIDECAR_PATH, sidecar);
  // Only this batch's files: the next batch is downloading into the same folder.
  await rm(trDir, { recursive: true, force: true });
  for (const b of batch) {
    if (b.wav) await rm(b.wav, { force: true });
    for (const f of b.frames ?? []) await rm(f, { force: true });
  }
  if (!args.quiet) {
    const done = Math.min(i + BATCH, todo.length);
    const rate = done / ((Date.now() - started) / 60_000);
    console.log(`  ${done}/${todo.length}  ok ${stats.ok}  silent ${stats.silent}  failed ${stats.failed}  gone ${stats.gone}  $${spent.toFixed(3)}  ${rate.toFixed(1)}/min  eta ${Math.round((todo.length - done) / rate)} min`);
  }
}

const summary = { at: new Date().toISOString(), stage: "video", model: MODEL, prompt: VIDEO_PROMPT_VERSION, ...stats, audioHours: Number(stats.audioHours.toFixed(2)), cost: Number(spent.toFixed(4)), seconds: Math.round((Date.now() - started) / 1000), stopped, pendingAfter: pending.length - stats.ok - stats.gone };
await mkdir(STATE_DIR, { recursive: true });
await appendFile(USAGE_LOG, JSON.stringify(summary) + "\n");
console.log(`done: ${stats.ok} videos described (${stats.silent} silent), ${stats.failed} failed, ${stats.gone} unavailable, $${spent.toFixed(3)}${stopped ? ` (stopped: ${stopped})` : ""}; ${summary.pendingAfter} still pending`);
await rm(work, { recursive: true, force: true });
if (stopped && /OpenRouter/.test(stopped)) process.exit(3);
