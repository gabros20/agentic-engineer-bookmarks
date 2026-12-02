// The media enrichment sidecar: public/data/media-enrich.json, keyed by post id.
//
// It lives OUTSIDE all-bookmarks.json on purpose: archiveTweetToBookmark keeps a fixed key list and
// xrelay's mergeArchive replaces a re-fetched tweet, so per-post fields written into the archive would
// be dropped on the next sync. Index builders join it in with attachMediaInfo (scripts/lib/archive.mjs).
//
// Entry: { v: prompt version, model, media: hash of the image URLs described, at, d: description }
//    or  { v, media, at, error, attempts }  (retried up to MAX_ATTEMPTS, then left alone)
//    or  { v, media, at, unavailable: true } (every image 403/404: deleted media)

import { createHash } from "node:crypto";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { homedir, setPriority as osSetPriority } from "node:os";
import { join } from "node:path";

export const SIDECAR_SCHEMA = "media-enrich/1";
export const MAX_ATTEMPTS = 3;

export function mediaHash(urls) {
  return createHash("sha1").update(urls.join("\n")).digest("hex").slice(0, 12);
}

export async function loadSidecar(path) {
  if (!existsSync(path)) return { schema: SIDECAR_SCHEMA, updatedAt: null, items: {} };
  const data = JSON.parse(await readFile(path, "utf8"));
  if (data.schema !== SIDECAR_SCHEMA) throw new Error(`${path}: unknown schema ${data.schema}`);
  return data;
}

/** Atomic write (temp + rename): a killed run never leaves a torn file. */
export async function saveSidecar(path, sidecar) {
  sidecar.updatedAt = new Date().toISOString();
  await writeFile(`${path}.tmp`, JSON.stringify(sidecar));
  await rename(`${path}.tmp`, path);
}

/** Does this post still need a (new) image description? A post the video stage described
 *  (kind "video": frames + transcript) is never redone from its thumbnail. */
export function needsWork(entry, promptVersion, hash) {
  if (!entry) return true;
  if (entry.kind === "video" && !promptVersion.startsWith("vid")) return false; // the image stage
  if (entry.v !== promptVersion || entry.media !== hash) return true; // prompt or media changed
  if (entry.d || entry.unavailable) return false;
  return (entry.attempts ?? 0) < MAX_ATTEMPTS;
}

/**
 * One writer at a time: the image and video stages both rewrite the whole sidecar from memory, so
 * two overlapping runs (a manual run during the daily sync) would silently drop each other's work.
 * Takes `<sidecar>.lock` (holding our pid); a lock whose process is gone is stale and taken over.
 * Returns release(); throws when another live run holds it.
 */
export function acquireLock(sidecarPath) {
  const lock = `${sidecarPath}.lock`;
  try {
    writeFileSync(lock, String(process.pid), { flag: "wx" });
  } catch {
    const pid = Number(readFileSync(lock, "utf8"));
    let alive = false;
    try {
      process.kill(pid, 0);
      alive = true;
    } catch {
      /* not running */
    }
    if (alive && pid !== process.pid) throw new Error(`another media enrichment run (pid ${pid}) is using ${sidecarPath}`);
    writeFileSync(lock, String(process.pid));
  }
  const release = () => {
    try {
      if (readFileSync(lock, "utf8") === String(process.pid)) unlinkSync(lock);
    } catch {
      /* already gone */
    }
  };
  process.once("exit", release);
  return release;
}

// ── pause / offline (the backfill runs on a laptop that sleeps, travels and loses its network) ──

/** `npm run autosync -- media pause` creates it; runners stop at the next post/batch, ticks skip. */
export const PAUSE_PATH = join(homedir(), ".config", "xbookmarks-sync", "media-paused");
export const isPaused = () => existsSync(PAUSE_PATH);

/** A failure that says "no network", not "this post is broken": never counted as an attempt. */
export function isNetworkError(message) {
  return /fetch failed|ENOTFOUND|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|timed? ?out|aborted|socket hang up|Failed to resolve|Connection refused|Network is unreachable|Input\/output error|status 0\b|^0 /i.test(
    String(message ?? ""),
  );
}

/**
 * Stop the run after `limit` network failures in a row (offline, asleep, VPN down): the work left is
 * still pending and the next run picks it up. Any success resets the streak.
 */
export function offlineGuard(limit = 4) {
  let streak = 0;
  return {
    fail() {
      streak += 1;
      return streak >= limit;
    },
    ok() {
      streak = 0;
    },
  };
}

/**
 * Ctrl-C / kill / logout: write what's done so far, then exit (entries are whole objects, so the
 * in-memory sidecar is always consistent). Work in flight is simply still pending next time.
 */
export function saveOnSignal(path, sidecar) {
  const handler = async (signal) => {
    try {
      await saveSidecar(path, sidecar);
      console.log(`\n${signal}: progress saved — run again (or let the hourly tick) to continue`);
    } finally {
      process.exit(130);
    }
  };
  process.once("SIGINT", handler);
  process.once("SIGTERM", handler);
  process.once("SIGHUP", handler);
}

// ── be a polite background job (the backfill runs on the laptop you're using) ──

/**
 * Put this process (and every child it spawns afterwards: ffmpeg, parakeet-mlx) into macOS's
 * background class: efficiency cores, throttled disk I/O, lowest scheduling priority. Foreground
 * apps win any contention, so the machine stays usable. No-op off macOS.
 */
export function runInBackgroundClass() {
  if (process.platform !== "darwin") return;
  spawnSync("/usr/sbin/taskpolicy", ["-b", "-p", String(process.pid)]);
  try {
    osSetPriority(19);
  } catch {
    /* not allowed: fine */
  }
}

/** Percent of memory macOS considers available (kern.memorystatus_level), or null. */
export function memoryLevel() {
  if (process.platform !== "darwin") return null;
  const out = spawnSync("/usr/sbin/sysctl", ["-n", "kern.memorystatus_level"], { encoding: "utf8" }).stdout;
  const n = Number(out?.trim());
  return Number.isFinite(n) ? n : null;
}

/**
 * Before a heavy step: wait while free memory is below `minPercent` (you're using the machine hard,
 * or it is swapping). Gives up after `maxWaitMin` → returns false, and the caller stops the run
 * cleanly (resumed by the next tick). Returns true when there's headroom.
 */
export async function waitForMemory(minPercent = 20, maxWaitMin = 10, say = () => {}) {
  const until = Date.now() + maxWaitMin * 60_000;
  let told = false;
  for (;;) {
    const level = memoryLevel();
    if (level === null || level >= minPercent) return true;
    if (Date.now() > until) return false;
    if (!told) say(`memory is tight (${level}% free) — waiting before the next batch`);
    told = true;
    await new Promise((r) => setTimeout(r, 30_000));
  }
}

/** The pid of a LIVE run holding the sidecar lock, or null (no lock, or a stale one). */
export function lockHolder(sidecarPath) {
  try {
    const pid = Number(readFileSync(`${sidecarPath}.lock`, "utf8"));
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}
