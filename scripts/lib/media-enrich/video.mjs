// Video helpers for scripts/enrich-video.mjs: find a post's video streams, pull only its audio,
// grab a few frames, and turn a parakeet-mlx transcript into timestamped chunks.
//
// Streams come from X's public embed endpoint (cdn.syndication.twimg.com/tweet-result): it lists every
// mp4 rendition plus an HLS master playlist whose audio-only renditions (32/64/128 kbps) let us fetch
// speech without the video. A master playlist without TYPE=AUDIO = a silent video.

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Tools by absolute path when PATH doesn't have them: the launchd agent's PATH has Homebrew but not
 *  ~/.local/bin, where `uv tool install` puts parakeet-mlx. */
export function toolPath(name) {
  for (const dir of [join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]) {
    if (existsSync(join(dir, name))) return join(dir, name);
  }
  return name;
}

const SYNDICATION = "https://cdn.syndication.twimg.com/tweet-result";
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

/** The token the embed endpoint expects (same derivation X's own embed widget uses). */
export function syndicationToken(id) {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

/** → { status: "ok", durationSec, master, mp4s: [{bitrate,url,height}] } | { status: "gone" } | { status: "none" } */
export async function fetchVideoInfo(id) {
  const res = await fetch(`${SYNDICATION}?id=${id}&token=${syndicationToken(id)}&lang=en`, {
    headers: { "user-agent": UA },
    signal: AbortSignal.timeout(20_000),
  });
  if (res.status === 404) return { status: "gone" };
  if (!res.ok) throw new Error(`syndication ${res.status}`);
  const text = await res.text();
  if (!text.trim() || text.trim() === "{}") return { status: "gone" };
  const data = JSON.parse(text);
  if (data.__typename === "TweetTombstone") return { status: "gone" };
  const video = (data.mediaDetails ?? []).find((m) => m.type === "video");
  if (!video?.video_info?.variants?.length) return { status: "none" };
  const variants = video.video_info.variants;
  const mp4s = variants
    .filter((v) => v.content_type === "video/mp4")
    .map((v) => ({ bitrate: v.bitrate ?? 0, url: v.url, height: Number(/\/(\d+)x(\d+)\//.exec(v.url)?.[2] ?? 0) }))
    .sort((a, b) => a.bitrate - b.bitrate);
  return {
    status: "ok",
    durationSec: (video.video_info.duration_millis ?? 0) / 1000,
    master: variants.find((v) => v.content_type === "application/x-mpegURL")?.url ?? null,
    mp4s,
  };
}

/** The smallest audio-only HLS rendition, or null when the video has no audio track. */
export async function audioPlaylist(masterUrl) {
  if (!masterUrl) return null;
  const res = await fetch(masterUrl, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`master playlist ${res.status}`);
  const audio = (await res.text())
    .split("\n")
    .filter((line) => line.includes("TYPE=AUDIO"))
    .map((line) => ({ uri: /URI="([^"]+)"/.exec(line)?.[1], rate: Number(/GROUP-ID="audio-(\d+)"/.exec(line)?.[1] ?? 1e9) }))
    .filter((a) => a.uri)
    .sort((a, b) => a.rate - b.rate)[0];
  return audio ? new URL(audio.uri, masterUrl).href : null;
}

export function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr: stderr.slice(-400) });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ code: -1, stderr: String(err) });
    });
  });
}

/** Audio playlist → 16 kHz mono WAV (what parakeet expects). */
export async function fetchAudio(playlistUrl, outPath, maxSec) {
  const res = await run(
    toolPath("ffmpeg"),
    ["-loglevel", "error", "-y", "-user_agent", UA, "-i", playlistUrl, "-vn", "-ac", "1", "-ar", "16000", ...(maxSec ? ["-t", String(maxSec)] : []), outPath],
    10 * 60_000,
  );
  if (res.code !== 0) throw new Error(`ffmpeg audio: ${res.stderr.trim().split("\n").at(-1)}`);
}

/** n frames at evenly spread points (20%…80%) of an mp4, ≤1024 px wide. Seeking makes ffmpeg read
 *  only the byte ranges around each frame, not the whole file. Returns the paths that worked. */
export async function grabFrames(mp4Url, durationSec, outPrefix, n = 3) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const at = durationSec > 0 ? (durationSec * (0.2 + (0.6 * i) / Math.max(n - 1, 1))).toFixed(2) : String(i);
    const path = `${outPrefix}-${i}.jpg`;
    const res = await run(
      toolPath("ffmpeg"),
      ["-loglevel", "error", "-y", "-user_agent", UA, "-ss", at, "-i", mp4Url, "-frames:v", "1", "-vf", "scale='min(1024,iw)':-2", "-q:v", "4", path],
      90_000,
    );
    if (res.code === 0) out.push(path);
  }
  return out;
}

/** The mp4 rendition to take frames from: ~720p is legible for screen recordings without being huge. */
export function frameSource(mp4s) {
  return mp4s.find((m) => m.height >= 700 && m.height <= 1100) ?? mp4s.findLast((m) => m.height < 700) ?? mp4s[0] ?? null;
}

/** parakeet-mlx JSON → { text, chunks: [[startSec, text], …] } grouped into ~30 s chunks. */
export function transcriptChunks(json, chunkSec = 30) {
  const sentences = (json?.sentences ?? []).filter((s) => s.text?.trim());
  const chunks = [];
  let current = null;
  for (const s of sentences) {
    if (!current || s.start - current.start >= chunkSec) {
      current = { start: s.start, parts: [] };
      chunks.push(current);
    }
    current.parts.push(s.text.trim());
  }
  const out = chunks.map((c) => [Math.round(c.start), c.parts.join(" ")]);
  const confs = sentences.map((s) => s.confidence).filter((c) => typeof c === "number");
  const conf = confs.length ? Number((confs.reduce((a, b) => a + b, 0) / confs.length).toFixed(3)) : null;
  const text = out.map(([, t]) => t).join(" ");
  return { text, chunks: out, conf, words: text ? text.split(/\s+/).length : 0 };
}

// Below this mean confidence parakeet is guessing: speech in a language it doesn't know (Chinese,
// Japanese…) comes out as English-sounding nonsense at 0.83–0.86; real speech scores 0.98+ (2026-12).
export const MIN_TRANSCRIPT_CONF = 0.9;
// Real speech runs ~100–180 words/min; a few words over a minute is background music or noise.
export const MIN_WORDS_PER_MIN = 30;

/** Why a transcript isn't real speech (→ dropped), or null when it's usable. */
export function transcriptProblem(t, durationSec) {
  if (!t?.chunks?.length) return "empty";
  if (t.conf !== null && t.conf !== undefined && t.conf < MIN_TRANSCRIPT_CONF) return `low confidence ${t.conf}`;
  const minutes = Math.max(durationSec, 1) / 60;
  if (t.words / minutes < MIN_WORDS_PER_MIN) return `${Math.round(t.words / minutes)} words/min`;
  return null;
}

/**
 * The `speech` label from what we know, not from the model (it said "talk" for 38 of 43 videos with
 * no speech at all, 2026-12): a kept transcript = talk; dropped as music = music; dropped for low
 * confidence = talk in a language parakeet doesn't know; anything else = none.
 */
export function speechKind(hasTranscript, droppedReason) {
  if (hasTranscript) return "talk";
  if (droppedReason === "music") return "music";
  if (/^low confidence/.test(droppedReason ?? "")) return "talk";
  return "none";
}

/** Set every video entry's `speech` from speechKind (in place); returns how many changed. */
export function normalizeSpeechLabels(items) {
  let changed = 0;
  for (const e of Object.values(items)) {
    if (e.kind !== "video" || !e.d) continue;
    const speech = speechKind(Boolean(e.tr?.chunks?.length), e.trDropped);
    if (e.d.speech !== speech) {
      e.d.speech = speech;
      changed += 1;
    }
  }
  return changed;
}
