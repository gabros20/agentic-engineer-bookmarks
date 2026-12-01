import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { generateObject } from "ai";
import { z } from "zod";

// ---------------------------------------------------------------------------
// LLM query expansion: an English translation (only for a non-English query) + up to 3 English
// rewrites (synonym-rich rephrase, narrower variant). The translation is returned SEPARATELY because
// the pipeline treats it differently from a rewrite: it's what the reranker scores against, so a
// Hungarian query ranks like its English twin, while an English query keeps being reranked against its
// own words (reranking an English title query against a paraphrase lost exact-title hits, eval 2026-12).
// Single source for the prompt/model, shared by the session-gated /api/expand
// route (browser broad search) and the MCP search tool (lib/server/bookmark-
// service.ts). Server-only: needs OPENROUTER_API_KEY.
// ---------------------------------------------------------------------------

// Same model as digest/chat: fast, cheap, follows short-output instructions reliably.
const MODEL = "openai/gpt-5.4-nano";

export const expandSchema = z.object({
  translation: z.string().nullable(),
  rewrites: z.array(z.string()).max(3),
});

export type QueryExpansion = { translation: string | null; rewrites: string[] };

const SYSTEM_PROMPT = [
  "You rewrite a user's search query for semantic search over an English-language tech/AI",
  "bookmark archive (X/Twitter posts and linked articles about AI agents, LLMs, coding tools).",
  "Return:",
  "translation: a faithful English translation of the query if it is NOT already English (keep product",
  "names and technical terms as they are); null if the query is already English.",
  "rewrites: up to 2 SHORT English search rewrites: 1. a synonym-rich rephrase using domain vocabulary;",
  "2. a narrower, more specific variant.",
  "Rules: no explanations, no labels, no numbering, no duplicates of the input query or the",
  "translation, no duplicate rewrites of each other. Each rewrite is a short search phrase, not a sentence.",
].join(" ");

/** Throws on LLM/network failure — callers choose whether that is fatal. */
export async function expandQuery(query: string, abortSignal?: AbortSignal): Promise<QueryExpansion> {
  const openrouter = createOpenRouter();
  const result = await generateObject({
    model: openrouter.chat(MODEL),
    schema: expandSchema,
    system: SYSTEM_PROMPT,
    prompt: `Query: ${query}`,
    temperature: 0.2,
    abortSignal,
  });
  const translation = result.object.translation?.trim() || null;
  return {
    translation: translation && translation.toLowerCase() !== query.trim().toLowerCase() ? translation : null,
    rewrites: result.object.rewrites,
  };
}
