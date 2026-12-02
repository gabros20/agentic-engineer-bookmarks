import type { MediaInfo, MediaTranscript } from "@/lib/media-text";

export type BookmarkPayload = {
  ok: boolean;
  schema_version: string;
  metadata?: {
    generated_at?: string;
    source?: string;
    filter?: string;
    max_requested?: number;
    scanned_count?: number;
    pages_fetched?: number;
    complete?: boolean;
    next_cursor?: string | null;
  };
  data: BookmarkPost[];
};

export type BookmarkPost = {
  id: string;
  text: string;
  author: {
    id?: string;
    name: string;
    screenName: string;
    profileImageUrl?: string;
    verified?: boolean;
  };
  metrics?: {
    likes?: number;
    retweets?: number;
    replies?: number;
    quotes?: number;
    views?: number;
    bookmarks?: number;
  };
  createdAt?: string;
  createdAtLocal?: string;
  createdAtISO?: string;
  media?: Array<{
    type?: string;
    url?: string;
    width?: number;
    height?: number;
    /** Poster image for video/GIF items (X's own first-frame still on pbs.twimg.com). */
    thumbnail?: string;
    durationMs?: number;
  }>;
  urls?: string[];
  isRetweet?: boolean;
  retweetedBy?: string | null;
  lang?: string;
  score?: number | null;
  articleTitle?: string;
  articleText?: string;
  /**
   * The author's own continuation of this post (their 🧵 reply chain), oldest first —
   * captured by `xrelay archive --threads` / `archive repair --threads`. Absent when there
   * is none (or it was not looked up yet).
   */
  thread?: BookmarkPost[];
  /** What the post's images show (vision-model description from the media-enrich.json sidecar,
   *  joined in at index-build / server load time). Absent until the post has been described. */
  mediaInfo?: MediaInfo;
  /** A video's transcript, joined like mediaInfo. */
  mediaTranscript?: MediaTranscript;
  quotedTweet?: {
    id?: string;
    text?: string;
    author?: {
      screenName?: string;
      name?: string;
    };
  };
};
