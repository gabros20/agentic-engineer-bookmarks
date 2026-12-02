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
 * Whether the index builders join the media descriptions into the SEARCH INDEX (lunr fields, vectors,
 * rerank excerpt). OFF until the ranking is tuned: with all 6.7k image descriptions in, the eval gate
 * failed (2 Dec 2026: article-title 1.0 → 0.75, hu-en-pair −0.12, visual 0.55 → 0.48) — generic
 * descriptions compete with real text matches. The sidecar is still built, published and shown
 * (MCP `image`, the post view); only search ignores it. Override for experiments: XB_MEDIA_INDEX=1.
 */
export const MEDIA_IN_INDEX = process.env.XB_MEDIA_INDEX === "1";

/** attachMediaInfo for the index builders, honoring MEDIA_IN_INDEX. */
export function joinMediaForIndex(posts, root) {
  return MEDIA_IN_INDEX ? attachMediaInfo(posts, `${root}/public/data/media-enrich.json`) : 0;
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
