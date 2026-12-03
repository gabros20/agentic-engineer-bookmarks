import type { MediaInfo, MediaTranscript } from "@/lib/media-text";
import type { BookmarkPost } from "@/lib/bookmark-types";
import type { GetBookmarkResult, SearchBookmarksInput, SearchBookmarksResult } from "@/lib/chat-tools";
import type { QueryOperators } from "@/lib/query-operators";
import { threadText } from "@/lib/thread-text";

// ---------------------------------------------------------------------------
// Pure post filters + tool-result mappers, shared by the browser UI
// (components/bookmarks-app.tsx: visiblePosts, the ⌘K chat tool executors) and
// the server-side query layer (lib/server/bookmark-service.ts, which backs the
// MCP server). Before this module these lived inline in bookmarks-app.tsx, so a
// non-browser caller could not apply `from:`/`before:`/`after:` or the
// content-type filter at all. Semantics are UNCHANGED — moved, not rewritten.
// No React, no Node APIs: safe to import from both sides.
// ---------------------------------------------------------------------------

export type ContentFilter = SearchBookmarksInput["filter"];

/** Post timestamp in ms (createdAtISO preferred, then createdAt, else epoch 0). */
export function postTime(post: BookmarkPost): number {
  return new Date(post.createdAtISO ?? post.createdAt ?? 0).getTime();
}

/**
 * Lowercased haystack for the cheap substring fallback used when the search Worker is
 * unreachable (UI offline mode, and the server-side degraded path).
 */
export function searchable(post: BookmarkPost): string {
  return [
    post.text,
    post.articleTitle,
    post.articleText,
    post.author.name,
    post.author.screenName,
    ...(post.urls ?? []),
    post.quotedTweet?.text,
    post.quotedTweet?.author?.name,
    post.quotedTweet?.author?.screenName,
    threadText(post),
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
}

export function hasActiveOperators(operators: Pick<QueryOperators, "from" | "before" | "after">): boolean {
  return Boolean(operators.from || operators.before || operators.after);
}

/**
 * T4.1 operator semantics: `from` = exact (lowercased) screenName match; `after` inclusive
 * lower bound; `before` EXCLUSIVE upper bound — see lib/query-operators.ts.
 */
export function matchesOperators(
  post: BookmarkPost,
  operators: Pick<QueryOperators, "from" | "before" | "after">,
): boolean {
  if (operators.from && post.author.screenName.toLowerCase() !== operators.from) return false;
  const time = postTime(post);
  if (operators.after && time < operators.after.getTime()) return false;
  if (operators.before && time >= operators.before.getTime()) return false;
  return true;
}

/** The chat/MCP content-type filter (not the UI's richer `scope` selector). */
export function matchesContentFilter(post: BookmarkPost, filter: ContentFilter | undefined): boolean {
  if (filter === "article") return Boolean(post.articleTitle || post.articleText);
  if (filter === "media") return (post.media?.length ?? 0) > 0;
  if (filter === "video") return (post.media ?? []).some((m) => m.type === "video");
  if (filter === "image") return (post.media ?? []).some((m) => m.type === "photo");
  if (filter === "repo") return externalLinks(post).some((url) => REPO_HOST.test(url));
  if (filter === "link") return externalLinks(post).length > 0;
  if (filter === "text") return !post.media?.length;
  return true;
}

// Code/model repositories: what "find me the repo" research wants.
const REPO_HOST = /^https?:\/\/(www\.)?(github\.com|gitlab\.com|huggingface\.co|codeberg\.org|npmjs\.com|pypi\.org)\//i;

/**
 * The post's external links (expanded by xrelay), its own first and then its author's thread replies
 * (where repo links usually live: "repo in the first reply"), minus links back to X itself, deduped.
 * Counting the thread lifts posts with a repo link from 616 to 2,003 (Dec 2026).
 */
export function externalLinks(post: BookmarkPost): string[] {
  const all = [...(post.urls ?? []), ...(post.thread ?? []).flatMap((t) => t.urls ?? [])];
  return [...new Set(all.filter((url) => /^https?:\/\//.test(url) && !/^https?:\/\/(www\.)?(x|twitter)\.com\//i.test(url)))];
}

/** article | video | image | text — what a post is, at a glance. */
export function postKind(post: BookmarkPost): "article" | "video" | "image" | "text" {
  if (post.articleTitle || post.articleText) return "article";
  if ((post.media ?? []).some((m) => m.type === "video")) return "video";
  if (post.media?.length) return "image";
  return "text";
}

export function postUrl(post: BookmarkPost): string {
  return `https://x.com/${post.author?.screenName ?? "i"}/status/${post.id}`;
}

/** One compact search hit (text capped at 280 chars) — the search_bookmarks tool row. */
export function toSearchHit(post: BookmarkPost): SearchBookmarksResult["results"][number] {
  return {
    id: post.id,
    author: post.author?.name ?? post.author?.screenName ?? "",
    screenName: post.author?.screenName ?? "",
    text: (post.text ?? "").slice(0, 280),
    articleTitle: post.articleTitle,
    url: postUrl(post),
    createdAt: post.createdAtISO ?? post.createdAt,
    likes: post.metrics?.likes,
    bookmarks: post.metrics?.bookmarks,
    kind: postKind(post),
    ...(externalLinks(post).length ? { links: externalLinks(post).slice(0, 3) } : {}),
    ...(post.mediaInfo?.summary ? { image: post.mediaInfo.summary.slice(0, 200) } : {}),
  };
}

/** The `image` payload (MCP get_bookmark, the post view): what the images show, compact. */
export function imageDetail(m: MediaInfo, transcript?: MediaTranscript) {
  const shows = (m.products_visible ?? []).map((p) => p.name);
  const style = [...(m.ui_type ?? []), ...(m.visual_style ?? [])];
  return {
    summary: m.summary,
    ...(shows.length ? { shows } : {}),
    ...(m.visible_text ? { visibleText: m.visible_text } : {}),
    ...(m.tool_purpose ? { purpose: m.tool_purpose } : {}),
    ...(style.length ? { style } : {}),
    ...(m.spoken_topics?.length ? { spokenTopics: m.spoken_topics } : {}),
    ...(transcript?.chunks?.length ? { transcript: transcriptExcerpt(transcript) } : {}),
  };
}

const TRANSCRIPT_EXCERPT_CHARS = 1500;
/** "[0:00] text [0:31] text …" capped, so a reader can jump to the moment in the video. */
function transcriptExcerpt(t: MediaTranscript): string {
  const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  const full = t.chunks.map(([s, text]) => `[${mmss(s)}] ${text}`).join(" ");
  return full.length > TRANSCRIPT_EXCERPT_CHARS ? `${full.slice(0, TRANSCRIPT_EXCERPT_CHARS)}…` : full;
}

/** The full bookmark (incl. X Article body) — the get_bookmark tool payload. */
export function toBookmarkDetail(post: BookmarkPost): NonNullable<GetBookmarkResult["bookmark"]> {
  return {
    id: post.id,
    author: post.author?.name ?? post.author?.screenName ?? "",
    screenName: post.author?.screenName ?? "",
    text: post.text ?? "",
    articleTitle: post.articleTitle,
    articleText: post.articleText,
    ...(post.thread?.length ? { thread: post.thread.map((p) => p.text ?? "") } : {}),
    ...(externalLinks(post).length ? { links: externalLinks(post) } : {}),
    ...(post.quotedTweet?.text
      ? {
          quoted: {
            author: post.quotedTweet.author?.screenName ? `@${post.quotedTweet.author.screenName}` : (post.quotedTweet.author?.name ?? ""),
            text: post.quotedTweet.text,
            ...(post.quotedTweet.id && post.quotedTweet.author?.screenName
              ? { url: `https://x.com/${post.quotedTweet.author.screenName}/status/${post.quotedTweet.id}` }
              : {}),
          },
        }
      : {}),
    ...(post.mediaInfo ? { image: imageDetail(post.mediaInfo, post.mediaTranscript) } : {}),
    url: postUrl(post),
    createdAt: post.createdAtISO ?? post.createdAt,
    metrics: post.metrics,
  };
}
