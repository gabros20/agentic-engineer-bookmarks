import { after } from "next/server";

import { requireUser } from "@/lib/api-guard";
import { warmSearchEngine } from "@/lib/server/search-engine";

// Page-load warm-up for the search engine (lib/server/search-engine.ts): loading the ~45 MB index from
// R2 into a cold function instance takes 1–2 s, so the app calls this when it opens and when the search
// box gets focus (throttled client-side, lib/search-client.ts). It answers at once and loads in the
// background. Session-gated: no session → 401 and nothing is loaded. Uses no search quota.
export const runtime = "nodejs";

export async function GET() {
  const gate = await requireUser();
  if (!gate.ok) return gate.response;
  after(async () => {
    const result = await warmSearchEngine();
    if (result.ms > 200) console.log(`[search-engine] warm-up loaded v${result.version ?? "?"} in ${result.ms} ms`);
  });
  return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
}
