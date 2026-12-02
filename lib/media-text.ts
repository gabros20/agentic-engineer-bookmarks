/**
 * What a vision model saw in a post's images (scripts/enrich-media.mjs → the media-enrich.json
 * sidecar, joined onto the post as `mediaInfo` by the index builders). These helpers turn it into the
 * text search indexes. Mirrored verbatim by scripts/lib/search-core.mjs (the build-time side; drift
 * guarded in scripts/test-search-core.mjs).
 */
export type MediaInfo = {
  summary: string;
  ui_type: string[];
  layout: string;
  palette: string[];
  typography: string[];
  visual_style: string[];
  design_patterns: string[];
  products_visible: Array<{ name: string; evidence?: string }>;
  tool_purpose: string;
  problem_solved: string;
  visible_text: string;
  keywords: string[];
  /** Videos only: what is said in it (from the transcript). */
  spoken_topics?: string[];
};

/** The description as one searchable text (everything except the OCR'd text). */
export function mediaText(post: { mediaInfo?: MediaInfo }): string {
  const m = post.mediaInfo;
  if (!m) return "";
  return [
    m.summary,
    [...(m.ui_type ?? []), ...(m.visual_style ?? []), ...(m.design_patterns ?? [])].join(", "),
    m.layout,
    (m.palette ?? []).length ? `colors: ${m.palette.join(", ")}` : "",
    (m.typography ?? []).length ? `type: ${m.typography.join(", ")}` : "",
    (m.products_visible ?? []).map((p) => p.name).join(", "),
    m.tool_purpose,
    m.problem_solved,
    (m.spoken_topics ?? []).length ? `talks about: ${(m.spoken_topics ?? []).join(", ")}` : "",
    (m.keywords ?? []).join(", "),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Text visible in the images (the model's OCR): exact names, titles, labels. */
export function mediaOcrText(post: { mediaInfo?: MediaInfo }): string {
  return post.mediaInfo?.visible_text ?? "";
}

/** Short form for the reranker: summary + products + what the tool does. */
export function mediaExcerpt(post: { mediaInfo?: MediaInfo }): string {
  const m = post.mediaInfo;
  if (!m) return "";
  const products = (m.products_visible ?? []).map((p) => p.name).join(", ");
  return [m.summary, products ? `shows ${products}` : "", m.tool_purpose].filter(Boolean).join(". ");
}

/** Join the media-enrich.json sidecar onto posts as `mediaInfo` (in place; described entries only).
 *  Server twin of scripts/lib/archive.mjs attachMediaInfo. */
export function attachMediaInfo(
  posts: Array<{ id: string; mediaInfo?: MediaInfo; mediaTranscript?: MediaTranscript }>,
  sidecar: unknown,
): number {
  const items = (sidecar as { items?: Record<string, { d?: MediaInfo; tr?: MediaTranscript }> } | null)?.items;
  if (!items) return 0;
  let joined = 0;
  for (const post of posts) {
    const entry = items[post.id];
    if (entry?.d?.summary) {
      post.mediaInfo = entry.d;
      joined += 1;
    }
    if (entry?.tr?.chunks?.length) post.mediaTranscript = entry.tr;
  }
  return joined;
}

/** A video's transcript (scripts/enrich-video.mjs, parakeet-mlx): ~30 s chunks, `[startSec, text]`. */
export type MediaTranscript = { dur: number; chunks: Array<[number, string]> };

/** The transcript as plain text (what the embedder chunks; an excerpt goes to get_bookmark). */
export function transcriptText(post: { mediaTranscript?: MediaTranscript }): string {
  return (post.mediaTranscript?.chunks ?? []).map(([, text]) => text).join(" ");
}
