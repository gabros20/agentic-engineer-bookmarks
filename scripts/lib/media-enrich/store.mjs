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
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";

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

/** Does this post still need a (new) description? */
export function needsWork(entry, promptVersion, hash) {
  if (!entry) return true;
  if (entry.v !== promptVersion || entry.media !== hash) return true; // prompt or media changed
  if (entry.d || entry.unavailable) return false;
  return (entry.attempts ?? 0) < MAX_ATTEMPTS;
}
