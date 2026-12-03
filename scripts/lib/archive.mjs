// Build-time twin of lib/xrelay-archive.ts (kept in sync by hand).
// Shared by build-search-index.mjs, embed-new.mjs, and migrate-to-archive.mjs.
//
// Handles BOTH payload shapes:
//   - xrelay ArchiveFile:   { schema, source, generatedAt, count, tweets: [...] }
//   - legacy twitter-cli:   { ok, schema_version, metadata, data: [...] }

import { readFileSync } from "node:fs";

// ── xrelay ArchiveTweet -> app BookmarkPost (render/search shape) ─────────────

function mediaTypeIn(type) {
  // xrelay normalizes GIFs to 'gif'; the app/search expects 'animated_gif'.
  return type === "gif" ? "animated_gif" : type;
}

export function archiveTweetToBookmark(t) {
  const post = {
    id: t.id,
    text: t.text,
    author: {
      id: t.author?.id,
      name: t.author?.name ?? "",
      screenName: t.author?.handle ?? "",
      profileImageUrl: t.author?.avatar,
      verified: t.author?.verified,
    },
    metrics: t.metrics,
    createdAt: t.createdAt,
    createdAtLocal: t.createdAtLocal,
    createdAtISO: t.createdAtISO,
    media: (t.media ?? []).map((m) => ({
      type: mediaTypeIn(m.type),
      url: m.url,
      width: m.width,
      height: m.height,
      thumbnail: m.thumbnail,
      durationMs: m.durationMs,
    })),
    urls: t.urls,
    isRetweet: t.isRetweet,
    retweetedBy: t.retweetedBy ?? null,
    lang: t.lang,
  };
  if (t.article?.title) {
    post.articleTitle = t.article.title;
    if (t.article.markdown) post.articleText = t.article.markdown;
  }
  if (t.quoted) {
    post.quotedTweet = {
      id: t.quoted.id,
      text: t.quoted.text,
      author: { screenName: t.quoted.author?.handle, name: t.quoted.author?.name },
    };
  }
  // The author's own continuation (xrelay archive --threads), mapped like a post.
  if (t.thread?.length) post.thread = t.thread.map(archiveTweetToBookmark);
  return post;
}

/** Accept either payload shape; return BookmarkPost[]. */
export function normalizeBookmarkPayload(payload) {
  if (!payload || typeof payload !== "object") return [];
  if (Array.isArray(payload.tweets)) return payload.tweets.map(archiveTweetToBookmark);
  if (Array.isArray(payload.data)) return payload.data;
  return [];
}

/**
 * Join the media enrichment sidecar (public/data/media-enrich.json, scripts/enrich-media.mjs) onto
 * normalized posts as `post.mediaInfo` (in place; returns the count joined). Only described entries
 * count; an absent or unreadable sidecar joins nothing (index builds never fail on it).
 */
export function attachMediaInfo(posts, sidecarPath) {
  let sidecar;
  try {
    sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
  } catch {
    return 0;
  }
  let joined = 0;
  for (const post of posts) {
    const entry = sidecar.items?.[post.id];
    if (entry?.d) {
      post.mediaInfo = entry.d;
      joined += 1;
    }
    // A video's transcript (scripts/enrich-video.mjs): [[startSec, text], …] in ~30 s chunks.
    if (entry?.tr?.chunks?.length) post.mediaTranscript = entry.tr;
  }
  return joined;
}

/**
 * Which parts of the SEARCH INDEX the media descriptions join. History: all parts at once first FAILED
 * the gate (2 Dec 2026) — but the eval's labels had been judged from post text only, so a post found
 * by its image counted as a miss, and one article title sat at #9 by a hair. With image-aware labels
 * (scripts/eval-label.mjs --relabel) and the article title first in the rerank doc, lunr + rerank win.
 * The sidecar is always built, published and shown (MCP `image`, the post view).
 *
 * Per part, because they behave differently: "lunr" (the `media`/`media_ocr` keyword fields),
 * "rerank" (the [image: …] excerpt the cross-encoder reads), "vector" (one extra embedding per post +
 * transcript chunks). DEFAULT_MEDIA_PARTS is what ships; XB_MEDIA_INDEX overrides it for experiments:
 * "lunr,rerank", "all" / "1", or "none".
 */
// lunr + rerank since 2 Dec 2026 (eval with image-aware labels: overall recall@10 0.610 → 0.625,
// MRR 0.736 → 0.743; visual 0.44 → 0.50, recommend 0.48 → 0.52, en-topic 0.62 → 0.65; no class down
// > 0.05).
// + "vector" since 3 Dec 2026 (one embedding per description + video transcript chunks): overall
// recall@10 0.585 → 0.637, MRR 0.696 → 0.720; video-speech (known-item queries by what is SAID)
// 0.43 → 0.79, visual 0.47 → 0.54; paraphrase −0.06. Index 22.4k vectors, lunr 55 MB.
const DEFAULT_MEDIA_PARTS = ["lunr", "rerank", "vector"];
function mediaParts() {
  const raw = process.env.XB_MEDIA_INDEX;
  if (raw === undefined || raw === "") return new Set(DEFAULT_MEDIA_PARTS);
  if (raw === "1" || raw === "all") return new Set(["lunr", "rerank", "vector"]);
  if (raw === "0" || raw === "none") return new Set();
  return new Set(raw.split(",").map((s) => s.trim()));
}
export const MEDIA_INDEX_PARTS = mediaParts();
export const MEDIA_IN_INDEX = MEDIA_INDEX_PARTS.size > 0;

/** attachMediaInfo for one index builder ("lunr" | "rerank" | "vector"), honoring MEDIA_INDEX_PARTS. */
export function joinMediaForIndex(posts, root, part) {
  return MEDIA_INDEX_PARTS.has(part) ? attachMediaInfo(posts, `${root}/public/data/media-enrich.json`) : 0;
}

// ── app BookmarkPost -> xrelay ArchiveTweet (one-time legacy migration) ───────

function mediaTypeOut(type) {
  return type === "animated_gif" ? "gif" : type;
}

export function bookmarkToArchiveTweet(b) {
  const handle = b.author?.screenName ?? "";
  const t = {
    id: b.id,
    url: handle ? `https://x.com/${handle}/status/${b.id}` : `https://x.com/i/status/${b.id}`,
    text: b.text ?? "",
    author: {
      id: b.author?.id ?? "",
      handle,
      name: b.author?.name ?? "",
      verified: b.author?.verified ?? false,
    },
    metrics: b.metrics ?? {},
  };
  if (b.author?.profileImageUrl) t.author.avatar = b.author.profileImageUrl;
  if (b.lang) t.lang = b.lang;
  if (b.createdAt) t.createdAt = b.createdAt;
  if (b.createdAtISO) t.createdAtISO = b.createdAtISO;
  if (b.createdAtLocal) t.createdAtLocal = b.createdAtLocal;
  if (Array.isArray(b.urls) && b.urls.length) t.urls = b.urls;
  if (Array.isArray(b.media) && b.media.length) {
    t.media = b.media.map((m) => {
      const item = { type: mediaTypeOut(m.type), url: m.url };
      if (m.width !== undefined) item.width = m.width;
      if (m.height !== undefined) item.height = m.height;
      if (m.thumbnail) item.thumbnail = m.thumbnail;
      if (m.durationMs !== undefined) item.durationMs = m.durationMs;
      return item;
    });
  }
  if (b.isRetweet) t.isRetweet = true;
  if (b.retweetedBy) t.retweetedBy = b.retweetedBy;
  if (b.articleTitle) t.article = { title: b.articleTitle, markdown: b.articleText ?? "" };
  if (b.quotedTweet) {
    t.quoted = {
      id: b.quotedTweet.id ?? "",
      url: "",
      text: b.quotedTweet.text ?? "",
      author: {
        id: "",
        handle: b.quotedTweet.author?.screenName ?? "",
        name: b.quotedTweet.author?.name ?? "",
        verified: false,
      },
      metrics: {},
    };
  }
  return t;
}

/** Largest snowflake id by BigInt comparison (the archive's newestId). */
export function newestId(tweets) {
  let best;
  for (const t of tweets) {
    try {
      const id = BigInt(t.id);
      if (best === undefined || id > best.v) best = { v: id, s: t.id };
    } catch {
      // skip non-numeric ids
    }
  }
  return best?.s;
}

/** Wrap ArchiveTweet[] in the xrelay ArchiveFile envelope. */
export function buildArchiveFile(tweets, generatedAt) {
  const file = {
    schema: "x-relay/archive@1",
    source: "bookmarks",
    generatedAt,
    count: tweets.length,
    tweets,
  };
  const newest = newestId(tweets);
  if (newest) file.newestId = newest;
  return file;
}
