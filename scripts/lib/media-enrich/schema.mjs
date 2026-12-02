// The media description contract (Phase 2): what a vision model writes for a post's images, so the
// post becomes findable by what it SHOWS (UI type, style, palette, typography, products, visible text)
// and not only by its tweet text. One call per post, up to MAX_IMAGES images + the post text.

export const MAX_IMAGES = 4;
export const PROMPT_VERSION = "img-v1";

export const SYSTEM_PROMPT = [
  "You index images from saved X (Twitter) posts so they can be found by search later.",
  "The archive is about AI, coding tools, design and product UI. You get the post text and its images.",
  "Describe what the images SHOW, in English, as JSON only, with these keys:",
  'summary: 1-2 sentences on what is shown (e.g. "dark analytics dashboard with a sidebar, KPI cards and line charts").',
  'ui_type: list, e.g. ["dashboard","landing page","mobile app","code editor","terminal","chart","diagram","slide","photo","3d render","icon set","component library"]; [] if not UI.',
  "layout: short phrase on the layout/composition, or \"\".",
  'palette: up to 5 dominant colors as plain words ("near-black", "lime green") ; [] for none.',
  'typography: fonts or type style you can identify ("geometric sans", "serif display", "monospace") ; [] if none.',
  'visual_style: e.g. ["minimal","dark mode","glassmorphism","brutalist","skeuomorphic","3d","illustration","retro"].',
  'design_patterns: notable UI patterns ("command palette","bento grid","sidebar nav","kanban").',
  "products_visible: [{name, evidence}] for products/brands/tools you can SEE (logo, name on screen); evidence = where. Never guess a brand.",
  "tool_purpose: if it shows a tool/app: what it does, else \"\".",
  "problem_solved: what problem that tool solves for its user, else \"\".",
  "visible_text: the most important text visible in the images (titles, headings, UI labels, code identifiers), max 300 chars.",
  "keywords: 5-15 search keywords someone would type to find this post by its images.",
  "Be concrete and factual; do not describe what is not visible. Output the JSON object only.",
].join("\n");

// Videos (scripts/enrich-video.mjs): the same fields from a few frames + the transcript, plus what is
// talked about. Replaces the thumbnail-only image description of that post.
export const VIDEO_PROMPT_VERSION = "vid-v1";
export const VIDEO_SYSTEM_PROMPT = [
  SYSTEM_PROMPT.replace("Output the JSON object only.", ""),
  "The images are frames from a VIDEO in the post (in order), and you also get an excerpt of what is said in it.",
  "Describe the video as a whole: what is shown and demonstrated across the frames, and what the speaker talks about.",
  'Add the key spoken_topics: 3-8 short phrases for what is SAID ("local LLMs on a Mac", "vibe coding"); [] if there is no speech.',
  'Add speech: "talk" if someone speaks (narration, a talk, a demo voice-over), "music" if the audio is a song or lyrics over music (the excerpt is lyrics, not about the product), "none" if there is no excerpt.',
  "Use the speech for summary, tool_purpose, problem_solved and keywords too. Output the JSON object only.",
].join("\n");

const LIST_KEYS = ["ui_type", "palette", "typography", "visual_style", "design_patterns", "keywords", "spoken_topics"];
const TEXT_KEYS = ["summary", "layout", "tool_purpose", "problem_solved", "visible_text"];

/** Parse + normalize a model's answer; null if it isn't a usable description. */
export function normalizeDescription(raw) {
  let obj = raw;
  if (typeof raw === "string") {
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      obj = JSON.parse(raw.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const out = {};
  for (const k of TEXT_KEYS) out[k] = typeof obj[k] === "string" ? obj[k].trim() : "";
  for (const k of LIST_KEYS) {
    out[k] = Array.isArray(obj[k]) ? obj[k].filter((v) => typeof v === "string" && v.trim()).map((v) => v.trim()) : [];
  }
  out.products_visible = Array.isArray(obj.products_visible)
    ? obj.products_visible
        .map((p) => (typeof p === "string" ? { name: p, evidence: "" } : p))
        .filter((p) => p && typeof p.name === "string" && p.name.trim())
        .map((p) => ({ name: p.name.trim(), evidence: typeof p.evidence === "string" ? p.evidence.trim() : "" }))
    : [];
  out.visible_text = out.visible_text.slice(0, 300);
  if (["talk", "music", "none"].includes(obj.speech)) out.speech = obj.speech;
  if (!out.summary) return null;
  return out;
}

/** pbs.twimg.com photo url → the "medium" rendition (≤1200 px long edge). */
export function mediumUrl(url) {
  const m = /^(https:\/\/pbs\.twimg\.com\/media\/[^.?]+)\.(jpg|jpeg|png|webp)/i.exec(url);
  return m ? `${m[1]}?format=${m[2].toLowerCase() === "jpeg" ? "jpg" : m[2].toLowerCase()}&name=medium` : url;
}

// Below this on BOTH sides an image is an icon/avatar-sized crop: not worth a description.
const MIN_IMAGE_PX = 200;
const bigEnough = (m) => !(m.width && m.height && m.width < MIN_IMAGE_PX && m.height < MIN_IMAGE_PX);

/** The post images to describe: photos (and video/GIF thumbnails as a fallback), at most MAX_IMAGES.
 *  A video's thumbnail is one frame: the video stage (keyframes + transcript) supersedes it later. */
export function imagesOf(post) {
  const media = (post.media ?? []).filter(bigEnough);
  const photos = media.filter((m) => m.type === "photo" && m.url).map((m) => mediumUrl(m.url));
  const thumbs = media.filter((m) => m.type !== "photo" && m.thumbnail).map((m) => m.thumbnail);
  return [...photos, ...thumbs].slice(0, MAX_IMAGES);
}

/** The user message: post text + images (as data URLs: not every provider fetches remote URLs). */
export function userContent(post, dataUrls) {
  const text = [post.article?.title ? `Article title: ${post.article.title}` : "", `Post by @${post.author?.handle ?? "?"}: ${post.text ?? ""}`]
    .filter(Boolean)
    .join("\n")
    .slice(0, 1500);
  return [{ type: "text", text }, ...dataUrls.map((url) => ({ type: "image_url", image_url: { url } }))];
}

/**
 * Brand guard: drop a product the model only GUESSED. A product whose evidence hedges ("likely",
 * "resembles", "looks like", "style of"...) is kept only if its name also appears in text we can check
 * (the model's OCR, the post / article / quoted text, the post's links). Guesses move to
 * products_unverified, which isn't indexed. Products the model says it saw (logo, name on screen) stay.
 */
export function guardProducts(description, post) {
  const norm = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  const haystack = norm(
    [description.visible_text, description.summary, post.text, post.article?.title, post.quoted?.text, ...(post.urls ?? [])].join(" "),
  );
  const hedged = /likely|possibly|probably|resembl|looks like|appears to be|seems|similar|style of|reminiscent|guess|might|maybe|could be|inferred/i;
  const verified = [];
  const unverified = [];
  for (const p of description.products_visible) {
    const key = norm(p.name);
    if (!hedged.test(p.evidence) || (key.length >= 2 && haystack.includes(key))) verified.push(p);
    else unverified.push(p);
  }
  return { ...description, products_visible: verified, products_unverified: unverified };
}
