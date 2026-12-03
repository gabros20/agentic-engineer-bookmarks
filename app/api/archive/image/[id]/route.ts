import { NextResponse, type NextRequest } from "next/server";

import { requireUser } from "@/lib/api-guard";
import { imageDetail } from "@/lib/bookmark-filters";
import { loadArchive } from "@/lib/server/bookmark-service";

// What a post's images show (the vision-model description from the media-enrich.json sidecar), for
// the post view's "In the image" section. Fetched per post when the view opens, so the browser never
// downloads the whole sidecar. Session-gated like /api/archive (the prefix is allow-listed in
// proxy.ts; this route runs its own requireUser → JSON 401). Served from the function's cached
// archive (lib/server/bookmark-service loadArchive joins the sidecar), so it's a map lookup.
export const runtime = "nodejs";

const TRANSCRIPT_CHARS = 20_000;

export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const gate = await requireUser();
  if (!gate.ok) return gate.response;

  const { id } = await params;
  if (!/^\d{1,25}$/.test(id)) return NextResponse.json({ error: "bad id" }, { status: 400 });

  try {
    const { byId } = await loadArchive();
    const post = byId.get(id);
    const media = post?.mediaInfo;
    if (!media) return NextResponse.json({ image: null }, { status: 404, headers: { "cache-control": "private, max-age=300" } });
    // A video's transcript as [startSec, text] chunks (capped: a 45-min talk is ~40k chars).
    let budget = TRANSCRIPT_CHARS;
    const transcript = (post.mediaTranscript?.chunks ?? []).filter(([, text]) => (budget -= text.length) > 0);
    return NextResponse.json(
      { image: imageDetail(media), transcript: transcript.length ? transcript : null },
      { headers: { "cache-control": "private, max-age=300" } },
    );
  } catch (err) {
    console.error("[archive/image] failed:", err);
    return NextResponse.json({ error: "unavailable" }, { status: 503 });
  }
}
