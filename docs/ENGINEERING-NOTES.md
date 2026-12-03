# Engineering notes — search stack + AI features

A durable, reuse-oriented record of the technical findings, decisions, and problem→solution→validation
chains from building this app's search + AI layer. Written so a future session (human or agent) can
reuse the reasoning without re-deriving it. Skim the tables; read the P→S→V log when debugging something similar.

Scope of the work captured here:
1. **In-browser search upgrade** (MiniLM→e5, chunked article vectors, lunr hybrid, floors, rerank, operators).
2. **Server-side search migration** to a Cloudflare Worker (bge-m3 + bge-reranker) — killed the typing freeze + 135 MB mobile download.
3. **Post-cutover follow-ups** — handle-recall recovery, sync-pipeline integration, docs.
4. **AI Digest + chat upgrade** — gemini-3.6-flash, deeper Worker sourcing, research-brief format.

---

## 1. Final architecture (quick reference)

```
Browser (Vercel static, ML-FREE)          Vercel /api (session-gated)          Cloudflare Worker / Workers AI
────────────────────────────────          ───────────────────────────          ─────────────────────────────
type query ─► lib/search-client.ts ──────► /api/search (session + quota) ──────► worker/src/index.ts /search
  (debounced, AbortController+timeout)       fail-closed X-Proxy-Secret          keyword (lunr) ⊕ bge-m3 ⊕ rerank
render ranked ids from local posts                                              data from private R2 via manifest.json (versioned)
                                                                                @cf/baai/bge-m3 + bge-reranker-base
AI Digest / ⌘K chat ──► /api/digest,        session-gated + per-user daily
  /api/chat, /api/expand                     quota (lib/api-guard.ts) ──────────► deepseek-v4.1-flash-1017 (OpenRouter)
  digest re-queries the Worker at ~50        digests + chats persist to Neon (user-scoped, cross-device)
```

All routes require a Better Auth session (401 otherwise). The Worker is no longer publicly reachable —
only `/api/search` (holding `SEARCH_PROXY_SECRET`) can call it. See §8 for the auth/DB layer.

- **Client ships zero ML** (no transformers.js/onnx/lunr in the bundle). It sends the query to the Worker and renders `{id,score}`.
- **Worker** owns the whole hybrid pipeline; reuses the *same* ranking math as the (now-removed) client path via `lib/bookmark-search.ts` + `lib/rerank-core.ts` bundled into the Worker.
- **Data** = JSON in the private R2 bucket (§9). The four search files are published versioned (`v/<hash>/…`) with `manifest.json` switched last; the Worker loads via the manifest, caches per isolate and re-checks it once a minute (`x-data-version` on `/search`).
- **Deploy split:** client/docs ship via `git push` → Vercel; **Worker code/ranking changes need `npm run deploy:worker`**; **data** reaches the Worker via `npm run upload:r2` (no redeploy).

Live: worker `bookmark-search.t-gabor880312.workers.dev`, app `agentic-engineer-bookmarks.vercel.app`.

---

## 2. Decision log (the "why")

| Decision | Chosen | Rejected (and why) |
|---|---|---|
| Fix the typing freeze | Move ML off the main thread | Freeze = ML on the **main thread**, not that it's local. A Web Worker or server both free the thread. |
| Where to run inference | **Cloudflare Worker (server-side)** | *Client Web Worker*: keeps 135 MB download + iOS memory risk → unequal mobile. *"Just use OpenRouter"*: OpenRouter has embeddings but **no reranker** endpoint, and rerank dominates the freeze. |
| Embedding backend | **Cloudflare Workers AI** (GPU, free 10k neurons/day) | OpenRouter (no rerank); HF Inference (free tier only $0.10/mo); Vercel function running transformers.js (CPU cold-start + slow rerank). |
| Embedding model | `@cf/baai/bge-m3` (multilingual, 1024-dim) | bge-small-en (English-only); had to re-embed corpus anyway (query+doc vectors must be same model). |
| Vector store | Ship packed int8 `.bin` on Vercel, Worker fetches + dot-products in-memory | Vectorize free tier (5M stored dims) too small for 6,840×1024=7M dims; not worth it for a brute-force scan over ~7k vectors. |
| Semantic-only vs hybrid | **Keyword+semantic hybrid** (restored after eval FAIL) | Semantic-only lost handle (0.08) + article-title classes — see P→S→V #3. |
| Digest/chat model | `deepseek/deepseek-v4.1-flash-1017` (2026-10-28; was `google/gemini-3.6-flash`) | The original objection to open-weight models — weaker **Hungarian** + **strict streamed structured output / tool-calling** — was re-tested live on 2026-10-28 through the real `streamObject`/`streamText` paths: valid `digestSchema` in EN + HU (34/34 cited ids real), a 10-step tool loop, fluent HU. ~5x cheaper ($0.15/$0.60 vs $0.75/$3.75 per M) and faster (digest 10s vs 24s). Revert = one `MODEL` constant per route. |
| Video posters + inline playback | Render X's own poster (`media.thumbnail`, `pbs.twimg.com/*_video_thumb`, as `?format=webp&name=small|medium` — both params needed, ~28 KB vs ~107 KB jpg) with a click-to-play `<video>` on the stored mp4. App-wide `Referrer-Policy: same-origin` (`next.config.ts`) because `video.twimg.com` 403s any foreign Referer and `<video>` has no per-element policy (verified in headless Chrome: plays with it, media error 4 without); not `no-referrer`, which nulls a same-origin POST's Origin and breaks Better Auth. The ~2k legacy-import posts with no poster were backfilled once (2026-10-28, 1979/2001; 22 deleted) by `npm run backfill:posters` via X's cookie-less syndication endpoint; xrelay captures posters for every new bookmark. | No frame extraction needed — X already produces the poster. |
| Sync embeddings over the Workers AI REST API (2026-10-29) | `scripts/lib/embed-transport.mjs`: `POST /accounts/{id}/ai/run/@cf/baai/bge-m3` with the sync's `CLOUDFLARE_API_TOKEN` instead of a throwaway `wrangler dev` + `/embed`. Same model/billing (the AI binding was remote even under wrangler dev); vectors match the stored index to cosine ≥ 0.9996 (int8 rounding). Fallback: local `wrangler dev` on OS-assigned free ports (+ inspector port), probed before use. `FatalEmbedError` (401/403/4xx, ECONNREFUSED) stops at once instead of hours of retries; 429/5xx/3030 back off with Retry-After. | Root cause of the 2026-10-29 failure: fixed port 8799 owned by another app. Embed step 60 s → 4 s. |
| Versioned R2 publish (2026-10-29) | `upload-r2.mjs` puts the four Worker-loaded files under `v/<sha256-12>/…` and writes `manifest.json` LAST; last 3 versions kept, older pruned. Worker reads the manifest (legacy flat keys if absent), re-checks its ETag inline at most once a minute per isolate (on the request path — with one user and long idle gaps a background check served the first post-publish search stale data). The autopilot publishes when the local fingerprint ≠ the LAST PUBLISHED one (not ≠ run start), so a failed upload is retried, then polls `x-data-version` until the live Worker serves it. | Before: sequential flat uploads (`meta` before `bin`) could map vectors onto the wrong posts in a cold isolate; live isolates never reloaded. |
| Sync autopilot v2 (2026-10-29) | launchd ticks hourly + `RunAtLoad`; `scripts/lib/sync-state.mjs` `shouldRun()` (daily slot, 2 h retries ×4/day, >26 h catch-up, offline doesn't count). O_EXCL lock with age check, `caffeinate`, preflights via API (token verify ~1 s vs 22 s `npx wrangler whoami`), weekly xrelay update only if newer + rollback. Failures classified (`sync-errors.mjs`) → one notification per cause per day from a branded applet (`notifier.mjs`, osacompile + iconutil + ad-hoc codesign; click → status page). `setup`/`doctor` commands. | Unit-tested decision table (`npm run test:autosync`). |
| Author threads (2026-10-29) | xrelay 1.7: `engine.selfThread` reads ONE TweetDetail page (rich) and keeps the author's reply chain — posts by the root's author whose `in_reply_to_status_id_str` is the root or another chain post (X's `tweetDisplayType: "SelfThread"` label only as fallback); follows the self-thread module's in-module `ShowMore` cursor (`TimelineAddToModule` response) up to 5 pages. Stored as `thread` + `threadCheckedAt` on the ArchiveTweet; `archive --threads` does new posts (≤100/run), `archive repair --threads` the backlog (sequential, 3 s delay, stops on 429/auth, checkpoints every 25, re-checks posts checked while < 48 h old); `mergeArchive` keeps a captured thread when a post is re-pulled. App: `post.thread` → thread section in the detail view, 🧵 N on cards; search gets a lunr `thread` field (boost 2), extra embedding chunk parts after the article chunks (main vector unchanged), and a 300-char rerank excerpt. | Filtering replies by a leading `@mention` (heuristic; the reply-id chain is exact). The bookmarks timeline carries no thread marker (checked live), so the backlog checks every post with replies (~6.2 k, ~300/run). |
| Cross-device sign-in (2026-10-29) | The sign-in email carries a magic link AND a 6-digit code (Better Auth `magicLink` + `emailOTP`, 10-min TTL, OTP hashed, 5 attempts); `POST /api/login/send` runs both inside an AsyncLocalStorage collector (`lib/sign-in-email.ts`) so they go out as ONE email; both hooks share the send-gate (`mayEmail`). The login page's "check your email" step takes the code. For MCP clients with a loopback redirect (Claude Code: `http://localhost:<port>/callback` on the computer that started), the link's callbackURL goes through `/login/continue` (base64url target — Better Auth decodes the callbackURL once, so a nested query would split) and `/consent` checks it too: on a phone/tablet both show "Finish on your computer" instead of redirecting the phone to its own localhost (previously: "Safari can't open the page"; with consent remembered, authorize skips /consent entirely, hence the interstitial). Invite code optional for returning users (the gate never emailed unknown addresses anyway; creation still invite-gated). E2E-tested: code on desktop → consent → loopback receives code → token exchange OK; link on iPhone → notice, 0 localhost hits. | Device-approval polling ("approve on your phone, the computer continues") — classic phishing vector (an attacker starts the flow with your email). A code typed where you started can't be phished that way. |
| UI: editorial catalog (2026-10-28) | Mobbin-referenced (mymind-style) redesign: hero serif search (Instrument Serif), sticky scope rail with live per-scope counts, media-first masonry (2 cols on phones), click → detail sheet (right panel / draggable bottom sheet, ←/→ to step, Open on X / star / copy / Ask AI); ⌘/Ctrl-click still jumps to X. Neutral monochrome tokens with OS-following dark mode + manual override (`html[data-theme]`, `lib/theme.ts`, pre-paint script in `app/layout.tsx`); token NAMES unchanged so every panel re-themes; backdrops use `--color-scrim`. Grid images load `pbs` webp `small`/`medium` via srcset (~4x smaller than the original jpg). | Search/filter semantics unchanged (scope now applied after operators+text so the rail can count; filters commute). |
| Digest sourcing | Re-query the Worker at limit ~50 | Clustering the 30 on-screen results left the great search engine unused. |

Guiding principle that recurred: **keep the pure ranking logic single-sourced** (`lib/bookmark-search.ts`,
`lib/rerank-core.ts`) and reused by client, Worker, and the eval harness, with model-specific behavior
**gated on the index's `model`/`prefix_scheme`** so the e5 code path stays byte-identical and the eval
baseline never silently shifts.

---

## 3. Hard technical contracts (empirically verified)

### Workers AI — `@cf/baai/bge-m3` (embeddings)
- Call: `env.AI.run("@cf/baai/bge-m3", { text: string|string[], truncate_inputs: true })` → `{ data: number[][], shape:[n,1024] }`.
- **1024-dim, L2-normalized** (norm ≈ 1.0) → dot product == cosine, no re-normalize.
- **No e5-style prefixes** — embed RAW text (bge is prefix-free; unlike e5 which needs `query:`/`passage:`).
- **Input hygiene is mandatory** (the endpoint errors where transformers.js silently coped):
  - empty/whitespace-only text → `3030 invalid input` → fall back to a non-empty placeholder (`text || post.id`).
  - oversized single text → `3030` → pass `truncate_inputs: true` AND belt-and-suspenders cap (~6000 chars).
  - **lone/unpaired UTF-16 surrogates** in some tweets → `3030`/`3043` → strip them (keep valid emoji pairs).
  - intermittent transient `3030` on valid text → retry-with-jitter + a multi-pass loop; make single-item failure **non-fatal** (placeholder) so a batch job always completes.

### Workers AI — `@cf/baai/bge-reranker-base` (rerank)
- Call: `env.AI.run("@cf/baai/bge-reranker-base", { query, contexts:[{text}], top_k? })` → `{ response:[{id:<orig index>, score:0..1}] }` **sorted desc**. Map `id` (the context index) back to the doc.
- Scores are sigmoid [0,1], sharply separated (relevant ~0.9 vs ~0.00004). Already normalized.
- **~0.017 neurons per 3-context rerank** → a 50-context rerank is well under 1 neuron. Free tier (10k neurons/day) is effectively unlimited here (~2,000 searches/day headroom; the one-time corpus re-embed was ~6,850 neurons).

### Wrangler / Cloudflare auth (a real time-sink)
- OAuth `wrangler login` was flaky: it let `wrangler dev` run in some shells but **failed `deploy`/`r2`/`whoami` non-interactively** ("set CLOUDFLARE_API_TOKEN").
- **Reliable fix: a gitignored `worker/.env` with `CLOUDFLARE_API_TOKEN=...`** — wrangler reads it automatically. Unblocks dev + deploy for subagents/CI. (Create token: dashboard → API Tokens → "Edit Cloudflare Workers" + Workers AI.)
- `wrangler dev` runs Workers AI **remotely** (bills the account) even locally. `wrangler check startup` measures cold-start CPU. First deploy may prompt to register a `*.workers.dev` subdomain.

### Cloudflare Worker runtime
- 128 MB memory; a startup CPU-time limit. **Load big data LAZILY (first request), not at module top-level** — keeps startup ~1 ms even with a 13 MB lunr index + 7 MB vectors.
- **Load-once caching pattern:** a module-scope `dataPromise` guarded so concurrent requests share one load — **but reset it to `null` on rejection**, else one transient load failure permanently poisons the isolate (every later request 500s until eviction). Same pattern for lazily-loaded models.
- Vectors: store as a compact **int8 `.bin`** (row-major) + a small `.meta.json` (ids/parts in row order). Read the `.bin` as an `Int8Array` and take zero-copy `subarray` views — no per-request `number[]` materialization.
- Data source is swappable via one abstraction: `DATA_BASE_URL` (HTTP fetch from Vercel CDN) in prod, or an R2 binding if added later (`loadData()` prefers R2 when bound).
- **The deployed Worker caches data per isolate → refreshing data requires a redeploy** (`npm run deploy:worker`).
- Gate any billable route (e.g. a dev-only `/embed`) behind a secret; keep `/search` public with pinned CORS (`ALLOWED_ORIGINS`).

### Vercel
- **`NEXT_PUBLIC_*` env is inlined at BUILD time** — must be set in the Vercel project *before* the build, or prod ships the fallback (we nearly shipped search pointing at `localhost`).
- Fluid Compute allows `maxDuration` up to 300 s (default 300). Bumped `/api/digest` to 120 s for the ~50-source gemini generation.
- A `git push` to `main` deploys the Vercel app + serves new `/data`, but does **not** touch the Cloudflare Worker.

### OpenRouter models (surveyed 2026-07, prices $/M in/out)
- `google/gemini-3.6-flash` 1.50/7.50 · `gemini-3.5-flash` 1.50/9 · `gemini-3.1-flash-lite` 0.25/1.50 · `gemini-2.5-flash-lite` 0.10/0.40
- `openai/gpt-5.4-nano` 0.20/1.25 (old) · `gpt-5.4-mini` 0.75/4.50 · `gpt-5.4` 2.50/15
- `qwen/qwen3.5-flash` 0.07/0.26 · `deepseek/deepseek-v3.2` 0.27/0.40 · `z-ai/glm-4.7-flash` 0.06/0.40 (cheap+smart, but HU + strict-schema/tool reliability are the risk for this app).
- `reasoning.effort` in `providerOptions.openrouter` is **OpenRouter's provider-agnostic** field (maps to Gemini's thinkingLevel) — NOT OpenAI-only. Don't drop it thinking it's OpenAI-specific; it caps interactive-route latency.
- A digest (~50 sources ≈ 10-15k in + 2-4k out) on gemini-3.6-flash ≈ ~$0.05. Cost is not the binding constraint on occasional AI features.

---

## 4. Problem → solution → validation log

**P1. macOS TCC blocked the whole project dir.** Mid-session, every tool got "Operation not permitted" on `~/Documents/...`; `~`, `~/Desktop`, `~/.claude` were fine. → Cause: macOS Documents-folder privacy (TCC) revoked for the terminal. → Fix: user re-granted Files-and-Folders / restarted the terminal. **Validation:** `ls ~/Documents` OK again. *Lesson: EPERM (not EACCES) on a `~/Documents` subtree with metadata still readable = TCC, not chmod.*

**P2. bge-m3 re-embed failed 4× before completing.** → empty text (`3030`) → `text||id`; a 15 000-char article main-vector (`3030`) → `truncate_inputs:true` + 6000-char cap; **lone UTF-16 surrogates** in one post (`3030`/`3043`) → strip unpaired surrogates; transient `3030` bursts → retry-jitter + multi-pass + **non-fatal single-item placeholder**. **Validation:** full corpus embedded (6,840 vectors, exact id/part parity with the e5 index, L2≈1 after de-quant). *Lesson: a hosted embedding endpoint enforces input limits transformers.js swallowed — sanitize (empty/oversized/surrogates) at the source; the fix is now baked into `scripts/embed-bge.mjs` for every future sync.*

**P3. The eval gate FAILED — and that was the system working.** Semantic-only bge (recall .557) lost **handle 0.25 vs e5 0.67** and **article-title 0.75 vs 1.0** — the keyword-dependent classes — while WINNING hu-topic (+0.10) and paraphrase (+0.25). → Root cause: T2 dropped keyword to lean-start. → Fix: restore the lunr hybrid in the Worker (the serialized index was already built). **Validation (T3b):** bge-hybrid **beats e5 on all three** (recall .625/mrr .520/ndcg .534), article-title back to 1.0, semantic wins kept. *Lesson: the golden-query gate caught a real regression BEFORE cutover; never cut over on a per-class regression even when the average improves.*

**P4. Handle class still lagged (0.25 vs 0.67) after the hybrid.** → Experiment 1: *skip rerank for bare handles* — measured **worse** (0.167); the reranker actually HELPS handle. Reverted. → Experiment 2: *keyword-dominant RRF weight for bare single-token exact queries* — measured handle **0.833** (beats e5). → Review flagged: it fires for ANY one-word Exact query (Exact is the default), and `1.0/0.0` zeroes semantic for one-word topic queries → **tuned to 0.85/0.15**. **Validation:** handle **0.75** (still > e5 0.667), overall recall **.688/.537/.565** (all > e5), semantic retained for topic words; verified live on prod ("rauchg" → @rauchg's posts top). *Lesson: measure each hypothesis; the obvious lever (skip rerank) was wrong; retain a semantic sliver rather than a knife-edge weight.*

**P5. Reviews caught bugs the implementers' own live tests missed.** (a) Chat `limit` pass-through **starved the client-side article/media filter** (35 candidates instead of the Worker's 240) — the implementer's `filter:"all"` smoke looked fine; review traced the filtered path → reverted. (b) Worker `dataPromise` **reject-memoization** poisoned isolates → reset-on-reject + live recovery test. (c) Dropping `reasoning.effort` on a *wrong premise* (thought OpenAI-only) uncapped interactive-chat latency → restored "medium". *Lesson: dual review (spec→quality) with an adversarial "rule out the regression the brief named" prompt earns its cost; a green happy-path smoke ≠ correct.*

**P6. Non-destructive sync.** Wiring the bge chain into `npm run sync` risked corrupting committed artifacts. → Gate: a sync on current data must be a clean no-op. **Validation:** dry-run embedded 0/changed 0, `git diff --stat public/data/` clean; F1 (backfilled-article stale main vector) fixed via a per-item content fingerprint and simulated. *Lesson: for any "rebuild in place" pipeline, make "no new input → byte-identical output" an explicit, tested acceptance criterion.*


**P7. The daily sync died on a port another app owned (2026-10-29).** The notification said only "wrangler dev exited early". → Log: `Address already in use (127.0.0.1:8799)`; `lsof` showed an unrelated app (OpenMaus) listening there; the "SIGKILL" line was a red herring (teardown waited on a process that had already exited). A pipeline review then found that a failed upload could be skipped forever, that publishes weren't atomic, and that there were no same-day retries. → Fix: Workers AI REST embeddings (no local server), versioned manifest publish, publish-vs-last-published, hourly self-retrying schedule, classified branded notifications, `setup`/`doctor`. **Validation:** REST vectors vs stored cosine ≥ 0.9996; with 8799 still occupied, sync-bge finished in 4 s via REST and via the forced local fallback (free port 58682, clean teardown, re-embedded vectors cosine ≥ 0.9996); first launchd run published v`c6baf7cd0581` and the live Worker confirmed it; a forced X-auth failure was classified `X_AUTH` with the fix and left the archive untouched; `test:autosync` 28/28.
---

## 5. Methodologies worth reusing

- **Spike first.** Before building against any external API, probe its real I/O empirically (a throwaway `wrangler dev` worker returning raw shapes). The bge/reranker contracts in §3 came from a 20-minute spike and pinned every later task. Saved rework.
- **Eval-gated ranking changes.** Golden queries (`scripts/eval-queries.json`, ~30 across en/hu/handle/article-title/phrase/paraphrase), metrics recall@10/mrr@10/ndcg@10 per class, a committed baseline, and a hard rule: **no ship on a regression; honest-revert is a valid outcome.** This is what made the migration trustworthy.
- **Floor calibration by grid sweep.** Broad-mode relevance floors (drop low-cos tail) were chosen by sweeping abs-cosine × relative-floor and picking the recall-preserving cell with the smallest tail — never guessed. bge cosines top ~0.67, so e5's 0.82 floor would have zeroed everything (model-specific calibration is mandatory).
- **Model-gate cross-cutting changes** so the old path stays byte-identical (e5 vs bge keyed on index `model`/`prefix_scheme`) — keeps the eval baseline valid and makes rollback trivial.
- **Orchestrate staged** (fresh implementer per task + spec→quality dual review). Reviews consistently found real Important issues the implementer's own tests missed (P5). Keep the review prompt adversarial and name the specific regression to rule out.
- **Verify the deliverable live**, not just tests — every model swap was confirmed streaming valid output (EN+HU) before trusting it; the freeze fix + digest format were confirmed in a real browser on prod.

## 6. Gotchas checklist (bit us or nearly did)

- [ ] All secrets are server-only — **no `NEXT_PUBLIC_*`** (Worker URL + `SEARCH_PROXY_SECRET` included). Set the server env vars in Vercel **before the build**.
- [ ] A Vercel push does NOT update the Cloudflare Worker → run `npm run deploy:worker` after Worker code/ranking changes — and it must go live **together** with the app merge (secret-gated Worker). Data changes need only `npm run upload:r2` (versioned manifest).
- [ ] neon-http has **no `db.transaction()`** → use `db.batch([...])` for multi-statement atomicity.
- [ ] Worker isolates cache data → they re-check `manifest.json` once a minute; a load-promise must reset on rejection. Never upload the search files under fixed keys again (a half-finished upload would be served as a mismatched set).
- [ ] Never hard-code a local port for tooling: another app owned 8799 and broke the sync. Ask the OS (`listen(0)`) — or avoid the local server entirely (REST).
- [ ] bge-m3 rejects empty/oversized/lone-surrogate input → sanitize at the source.
- [ ] wrangler OAuth ≠ token; non-interactive commands want `CLOUDFLARE_API_TOKEN` (gitignored `worker/.env`).
- [ ] `reasoning.effort` is OpenRouter-unified, not OpenAI-only.
- [ ] Chinese/open-weight LLMs: weaker Hungarian + strict-schema/tool reliability — A/B before trusting for HU structured features.
- [ ] Client-side filters after a search need the search to return a *generous* candidate set, not a tight limit (filter-starvation).
- [ ] macOS: `rm` may be aliased to `trash` (ignores `-f`) — use `/bin/rm` in scripts; `~/Documents` is TCC-protected.

## 7. Metrics + known limitations

**Search quality journey (recall@10 / mrr@10 / ndcg@10):**
- MiniLM (original): .411 / .380 / .348
- e5 v2 + lunr + floors + rerank (in-browser final): .615 / .493 / .501
- bge-hybrid on the Worker (shipped): **.688 / .537 / .565** — beats every prior stack; hu-topic and paraphrase notably up.

**Known limitations / optional follow-ups:**
- Data lives on Vercel static + Worker-fetched; **R2 is an optional hardening** (loadData already supports the binding).
- Handle recall (0.75) is great but the `from:handle` operator is still the exact way to list one author.
- The whole app is now behind login (see §8); the digest passkey is retired. `DIGEST_UNLOCK_SECRET` survives only as the seed invite code. Per-user daily quotas (search 300 / digest 10 / chat 40) bound the OpenRouter/Workers-AI cost.
- Plan docs for each effort: `docs/{SEARCH-UPGRADE,CLOUDFLARE-SEARCH,FOLLOWUPS,DIGEST-UPGRADE,AUTH-DB}-PLAN.md`.

---

## 8. Auth + DB layer (invite-gated accounts, sessions, quotas, persistence)

Added after the search/AI stack to make the app **private, invite-only, and account-based**, with
per-user history that syncs across devices. The search/ranking math above is untouched — this layer wraps
it in auth + a proxy.

### Stack
- **Neon Postgres** via **Drizzle ORM** (`lib/db/`), **neon-http** driver. Schema in `lib/db/schema.ts`; migrations in `drizzle/` (`db:generate` / `db:migrate`, the latter using the **unpooled** URL — pgbouncer rejects some DDL).
- **Better Auth** (`lib/auth.ts`): passwordless **magic link**, **DB-backed sessions** (not JWT), Drizzle adapter.
- **Resend** (`lib/email.ts`) sends the magic-link email. `MAGIC_LINK_SINK` is a dev/test seam that writes the raw link to a file instead of emailing — hard-disabled in production.

### Verified contracts (bit us or would have)
| Contract | Finding |
|---|---|
| neon-http has **no interactive transactions** | `db.transaction()` isn't available. Better Auth's Drizzle pg adapter reports `transaction: false` and never calls it, so neon-http is safe. The one multi-statement op we own (consume invite) uses **`db.batch([...])`**, which neon-http runs atomically. |
| Better Auth Drizzle **CLI diff** | Schema is faithful to Better Auth's official pg snapshot (singular table names, exact columns); `@better-auth/cli generate` produces an empty diff. Don't rename/drop those columns. |
| Atomic per-user quota without a txn | A single `INSERT … ON CONFLICT (userId, day) DO UPDATE SET count = count + 1 RETURNING count` is atomic server-side — sufficient for the daily counters. Day boundary = UTC (deterministic on serverless). |
| Returning users skip the gate | `databaseHooks.user.create.before` runs only for brand-new emails (Better Auth finds returning users by email first), so a returning user logs in with the link alone. |

### The invite gate (the hard security crux)
Email = identity; a **redeemed invite code = access**. Flow: `POST /api/invite/verify {code, email}` validates the code and upserts a short-lived `pending_signups` row (a reservation, 15-min TTL, 30s per-email reissue cooldown). Account creation is then blocked in `user.create.before` unless an unexpired `pending_signups` row exists for that email — and re-checked still-redeemable to close the ≤15-min window where a code could be exhausted/deactivated. `user.create.after` consumes the reservation (delete + bump `usedCount`) in one `db.batch`, fail-safe (a failure just leaves the row to expire; the invited user keeps access). `maxUses` counts committed redemptions **plus** outstanding reservations to prevent last-slot overshoot.

**Rate-limiting the guessing** (`/api/invite/verify`): a cheap **per-isolate in-memory** burst limiter in front, plus a **durable per-IP** limiter (`invite_verify_attempts` table) — only failed (invalid/exhausted-code) attempts are recorded; >10 per IP per hour → 429, bounding guessing across isolates. Valid codes write nothing; old rows pruned on write.

### Search proxy + Worker lockdown
Browser → same-origin **`/api/search`** (`lib/search-client.ts`, still zero ML) → session check + atomic daily quota → forward to the Worker with **`X-Proxy-Secret: SEARCH_PROXY_SECRET`**. The Worker's first statement is a fail-closed secret check, so the billable Workers-AI pipeline can't be hit directly. The Worker URL + secret are server-only (never `NEXT_PUBLIC_*`). Ranking is byte-identical to the pre-proxy path. The proxy's Worker fetch has a 12s `AbortSignal.timeout` so a hung Worker fails fast with a 502 instead of holding the function to `maxDuration`. **These two must deploy together** (see SYNC-AND-DEPLOY's atomic rollout).

### Per-user quotas + shared guard
`lib/api-guard.ts` single-sources the session gate + quota for search/digest/chat: `requireUser()` → session or 401; `enforceQuota(userId, kind, limit)` → `null` (proceed), a localized-by-client **429** (`search_quota`/`digest_quota`/`chat_quota`), or a clean JSON **500** if the quota upsert itself fails (guarded — never leaks a stack). Limits: **search 300 / digest 10 / chat 40** per UTC day; the increment happens **before** the work so an over-limit request never reaches the Worker/OpenRouter. The UI keys off the `code` to show a localized "daily limit reached" message (search degrades to substring with a distinct notice; digest/chat show it in-panel via a `fetch` interceptor on useObject/useChat).

### Digest + chat persistence (cross-device)
Digests persist server-side in `/api/digest`'s `streamObject` **`onFinish`** — the response **tees** the stream and drains one branch via `after()`, so persistence completes even if the client disconnects mid-stream (disconnect-safe). One row per `(userId, query)` (`onConflictDoUpdate`) so a regen replaces rather than appends. Chats persist via explicit Save (`/api/chats` upsert, stable id per open conversation). Both are user-scoped (IDOR-safe per-route `WHERE userId`) and read back on load, replacing the old per-device localStorage; a one-shot idempotent localStorage→DB migration seeds pre-existing local history.

### Tables (app-owned, beyond Better Auth's core four)
`invite_codes`, `pending_signups`, `invite_verify_attempts`, `saved_digests`, `chat_sessions` + `chat_messages`, `ai_usage_daily` (PK `(userId, day)`; `searchCount`/`digestCount`/`chatCount`).

## 9. Data lockdown — private R2, no public CDN (T8)

**The problem.** Before T8 all bookmark data was static JSON under `public/data/*`, served by Vercel's
CDN. Even though the UI is invite-gated, the files themselves were publicly fetchable by URL — including
`all-bookmarks.json`, the user's **entire raw archive** (the actual private content), plus the vector /
lunr / rerank index (the paid-Workers-AI-embedding output). The login wall protected the *UI*, not the
*data*.

**The fix.** One **private R2 bucket** (`bookmark-search-data`) holds everything; nothing is served from
the CDN. Two consumer paths:
- **Search index** (`search-index-bge.bin` + `.meta.json`, `lunr-index.json`, `rerank-docs.json`) — read
  **server-side** by the Worker via its `SEARCH_DATA` R2 binding (`fetchAsset`/`loadData`), cached per
  isolate. Never touches the browser.
- **Raw archive** (`all-bookmarks.json`) — the browser's data Web Worker (`lib/data-worker.ts`) needs it
  to render cards, so it can't be Worker-server-only. It's served through **`/api/archive`** (Vercel,
  `requireUser` → JSON 401 if anon, allow-listed in `proxy.ts`) → secret-gated Worker **`GET /archive`**
  (`X-Proxy-Secret`, same gate as `/search`) → `SEARCH_DATA.get('all-bookmarks.json')`, **streamed**
  through both hops (no buffering the ~9 MB payload) with `Cache-Control: private, max-age=300`. No
  per-user quota (it's a once-per-load render fetch, not a billable model call — the session gate is the
  control). Reuses the existing `SEARCH_ENDPOINT` + `SEARCH_PROXY_SECRET`; **no new env vars.**

**`fetchAsset` dev fallback.** `fetchAsset` prefers R2, but on an R2 **miss** falls back to
`DATA_BASE_URL` *only if it's set*. Prod has no `DATA_BASE_URL` (removed from `wrangler.jsonc` vars) → a
miss is a hard, visible error. Local `wrangler dev` binds an **empty** local R2 simulation → every get()
misses → it falls back to the `worker/.dev.vars` `DATA_BASE_URL` (`localhost:8080/data`), so offline
dev/eval keep working against the files still on disk. (`wrangler dev --remote` uses the real R2 bucket —
used to validate the prod path before deploy.)

**Files leave git + CDN, stay on disk.** `.gitignore` ignores all of `public/data/`; `git rm --cached`
untracked it. The files remain in the working tree for dev/eval (`cd public && python3 -m http.server
8080`), but are gone from git history-going-forward and from the Vercel build (untracked ⇒ not deployed
⇒ 404 on the CDN). The private repo + private R2 are the only copies of the archive that ship anywhere.

**Refresh path.** `npm run upload:r2` (`scripts/upload-r2.mjs`, `wrangler r2 object put … --remote`) pushes
the 4 search assets + the archive to R2; it's the last step of `npm run sync`. Data no longer rides a
`git push` — see the updated SYNC-AND-DEPLOY runbook. **Requires R2 enabled on the account** (dashboard),
which was the one manual prerequisite.

**Verified (pre-deploy, against real R2 via `--remote`):** `/search "nextjs app router"` → 37 reranked
results (full R2→embed→lunr→rerank pipeline intact); `/archive` → byte-identical 9,173,483-byte stream;
Worker `GET /archive` gate returns 401 (no/wrong secret) / 405 (non-GET) / 200 (authed). Ranking code +
data are unchanged, so search results are identical to the CDN path — only the *source* moved.

## 10. AI UX refresh (2026-10) — design decisions

Research: Mobbin (ChatGPT, Perplexity, Copilot, DeepSeek, Raycast, Grok, Dropbox Dash, ClickUp) + a 375px WebKit audit in EN/HU of the old panels. What changed and why:

- **One activity row instead of a card per tool call** (`components/ai/agent-trace.tsx`). Live: shimmering status ("Searching “…” · 4s"); done: "Searched 4× · 116 results · read 3 · 16s", expandable into reasoning + per-search counts. Old UI stacked four English "search_bookmarks · Completed" cards.
- **Answer without a bubble, cited bookmarks as numbered chips + a swipeable source strip** (Perplexity). Citations are derived client-side: links whose x.com status id is in this message's tool results, numbered by first mention, de-duplicated by author+text.
- **Follow-ups** come from the model: the system prompt ends every answer with `<followups>…</followups>`; `splitFollowups` hides it (also mid-stream and half-typed tags).
- **Composer**: auto-growing textarea (1→6 lines), 16px (no iOS zoom), search context as a removable chip (the transport body is a function, so dropping it affects the next turn), send↔stop morph. Return = newline on touch, Enter = send with a keyboard.
- **Welcome** is outside the stick-to-bottom log (it read top-down but opened scrolled to the bottom).
- **Digest**: TL;DR as the lede, "where to start" callout, numbered themes with divided source rows (no cards in cards), skeleton + "Reading N bookmarks…" while streaming; a digest saved in the other language shows a "Rewrite in …" notice (`SavedDigest.language`).
- **Hungarian copy**: buttons ≤2 words ("AI-összegzés", "AI-rövidlista"); starter questions use "ebben a témában: {q}" to avoid a/az article agreement with arbitrary queries.
- Dropped Streamdown math/mermaid/CJK plugins and shiki (answers never need them; heaviest chunks).

Known follow-ups: client-side tool round-trips each POST /api/chat, so one multi-search question spends several of the 40 daily chat turns — moving `search_bookmarks` server-side (the MCP path already has `lib/server/bookmark-service.ts`) would fix both quota accounting and latency. Cited sources open x.com; opening the in-app detail view would be nicer.


## 11. Reading typography (2026-10)

Research: the Interfaces typography cheat sheet (60–75 characters per line, `text-wrap: pretty` only off long-form, grayscale antialiasing, `overflow-wrap: break-word`), Perplexity's answer CSS (prose capped at 65ch; articles 18px/1.6; lighter font weights in dark mode, e.g. sans regular 400 → 350–370; headings get more space above than below), and iOS's 17pt Body default. Long text now uses two tokens in `app/globals.css`, not per-file sizes:

- `text-read` (posts, threads, X articles, digest TL;DR): 17px/1.55 on phones and 18px/1.6 from `sm`. `text-read-sm` (chat answers, theme summaries, callouts): 16px/1.6, then 17px. Both are capped at `34em`, which gives about 40 characters per line at 375px and 68–73 on desktop (measured).
- `--color-read` is zinc-800 in light mode and zinc-200 in dark mode, a step below ink so long passages don't glare. `--font-weight-read` is 400, or 370 in dark mode, where light-on-dark text blooms. The body uses grayscale antialiasing.
- `prose-read` handles rendered markdown (the Streamdown root):
  - Blocks are 0.85em apart. Headings get 1.7em above and 0.4em below.
  - Section heads are set in Inter semibold. The serif is kept for titles.
  - Lists use outside markers in the muted color. This overrides Streamdown's `list-inside`, which wrapped text under the bullet, and its `py-1` on `li`.
  - The rules carry an element in their selectors so they outrank Streamdown's utility classes.
- `prose-settled` adds `text-wrap: pretty` only once a chat answer has finished streaming, because re-breaking lines mid-stream looks like jitter. It is not used on X articles, which are long-form.
- Hyphenation is Hungarian only (`:lang(hu)`) and only below `sm`. English at that width came out with about one hyphen every two lines. WebKit ignores `hyphenate-limit-chars`, so the `-webkit-hyphenate-limit-*` properties are set as well.
  - Language tags: post text gets X's `lang` (`contentLang` drops values such as `und`/`zxx`); the digest body gets the saved digest's `language`; a saved chat's log gets its `language`.
- The X article is no longer a tinted inset card. It is a hairline section at full column width with a longer preview (`max-h-96`).
- Inter's `opsz` axis was skipped on purpose. Without it every size uses the 14pt text cut, which is the right design for body copy, and the font stays smaller.

## 12. Search moved from the Worker into Vercel (2026-12)

**Problem.** From 1 Dec 2026, live search failed on most requests with Cloudflare error 1102
"Worker exceeded CPU time limit" (6 of 8 test requests; the MCP fell back to substring matching).

**Cause.** The account is on Workers Free, which allows about 10 ms of CPU per request. Measured in
Node on the real data (8,007 posts, 14.4k vectors, `lunr-index.json` 25.6 MB):

| Request | CPU |
|---|---|
| Cold: parse the lunr JSON (~256 ms) + `lunr.Index.load` (~173 ms) | ~0.5 s in Node, ~1.6 s in workerd |
| Warm: one int8 vector scan | ~21 ms per query variant |
| Warm, exact search | ~35–120 ms |
| Warm, broad search (up to 8 variants) | ~200–280 ms |

Cloudflare tolerates occasional overruns, which is why it used to work. As the data roughly doubled,
every request went over. Each kill also dropped the isolate's cache, so the next request was cold and
cost even more. Memory was close too: about 140 MB of heap for lunr against the 128 MB isolate limit.

**Decision.** Stay on free tiers and move the CPU work to Vercel. Workers Paid ($5/month) was the
alternative, and it stays the fallback if Vercel Hobby limits ever bind.
- `lib/search-pipeline.ts` holds the search steps: expansions, embed, keyword ⊕ vectors, hybrid,
  rerank. The model calls come from outside as a `SearchAi` adapter, and both runtimes use this file.
- `lib/server/search-engine.ts` loads the four index files through the Worker's `/data` relay, keeps
  them in the function instance (Fluid compute) and re-checks `manifest.json` each minute with an ETag.
  It calls the models through `/ai/embed` and `/ai/rerank`. Vercel needs no new credentials: the
  existing `SEARCH_PROXY_SECRET` gates the relay.
- The Worker's `/search` uses the same pipeline and stays only as the fallback in
  `runSearchRequest`. The relay routes accept only the search files and bounded model inputs (≤16
  texts, ≤64 contexts, ≤4k characters each).
- A warm-up at `/api/search/warm` runs on page load and search focus, throttled to once every
  5 minutes per tab.

**Validation.**
- Parity: the new engine and the Worker returned identical top-20 ids on 26/27 eval queries; the
  Worker failed on 5 more. The one difference was beyond position 5, consistent with reranker
  variance.
- Tests: `test:search` 53, `test:operators` 24, `test:chat` 6, `test:autosync` 36.
- `doctor`: its "Search relay" check sends a burst of 10 model calls and reads the manifest version.
- The sync's publish check now verifies the relay serves the new manifest.

**Next** (plan in `~/.claude/plans/jaunty-wishing-moon.md`): an eval refresh, image and video
enrichment, entity routing, and handling for "best X" questions.


**Production check (1 Dec 2026, after the deploy).** 10 searches in a row through the MCP: all
ranked, no warnings, no substring fallback.

## 13. Eval refresh + rerank against the translation, not a rewrite (2026-12)

**Eval harness.** `scripts/eval-bge.mjs` used to POST to a Worker's `/search`, which on Workers Free
fails with 1102. It now runs the live pipeline in-process (`scripts/lib/local-search-engine.mjs`: jiti
loads `lib/search-pipeline.ts` with the `@/` alias; data from `public/data`; model calls through the
deployed Worker's `/ai` relay). Nothing has to be started first, and a run takes about 10 s.
- **Production mode by default.** Broad queries get the same LLM expansion `/api/expand` makes, cached
  in the committed `scripts/eval-rewrites-cache.json` so reruns are deterministic (the LLM samples
  differently each call: one Hungarian query flipped between "self-improving" and "self-correcting").
- **Reference.** The gate compares per class against `scripts/eval-reference.json`; `--accept`
  promotes a run. The July `eval-baseline-bge.json` (5.6k posts) stays as history.
- **Handle labels.** Each handle query had 3 hand-picked posts. With 8k posts, newer posts by the same
  author rightly outrank them, so recall fell to 0.08 while the top 10 was 88% that author. Handle
  queries now carry `relevant_author`, and their recall is author precision@10.
- New classes are accepted (`visual`, `video-speech`, `recommend`, `entity-mention`, `hu-en-pair` with
  a `pair` key → top-10 overlap). The queries follow.

**Bug found by the eval.** The pipeline reranked against `rewrites[0]`, which was meant to be the
English translation of a Hungarian query. For an English query the LLM skips the translation, so
`rewrites[0]` was a paraphrase: "What the hell is a loop, anyway?" was reranked as "What is a loop in
programming", and article-title recall fell from 1.0 to 0.75 in production mode.
**Fix.** `/api/expand` returns `{ translation, rewrites }` (the translation is null for English). The
search request carries `translation`; the pipeline embeds it with the rewrites and reranks against it,
else against the query itself (`normalizeTranslation` in `lib/search-pipeline.ts`). Old clients that
send only `rewrites` get the raw-query rerank.

| class (production mode) | before fix | after |
|---|---|---|
| article-title | 0.75 | 1.0 |
| paraphrase (MRR) | 0.29 | 0.50 |
| en-topic | 0.5625 | 0.5625 |
| hu-topic | 0.6 / 0.4 (LLM sample) | 0.4 |
| overall recall@10 | 0.72 | 0.72 (MRR 0.57 → 0.64) |

Without any rewrites the same set scores hu-topic 0.3 and paraphrase 0.25: the LLM expansion is worth
having.

**Eval grown to 92 queries (1 Dec 2026).** `scripts/eval-label.mjs` labels drafts from
`scripts/eval-drafts.json`. For each one it pools the pipeline's top 40 (production mode) with archive
posts that contain the draft's `terms`, and has an LLM judge (deepseek-v4.1-flash, text only) grade
each post 0/1/2 against the draft's `intent`. Grade-2 posts become the labels (at most 8, spot-checked
by hand; about 1M judge tokens for 60 drafts). Handle drafts use `relevant_author`.
New classes: recommend 12, visual 12 (text-only labels, re-labeled after media enrichment),
entity-mention 3, hu-en-pair 8 pairs, plus 7 en-topic, 6 paraphrase and 4 handle queries. Part of each
pool comes from current search, so the new classes score optimistically: they're a reference for
measuring change, not an absolute grade.

| class | n | recall@10 | MRR@10 |
|---|---|---|---|
| recommend | 12 | 0.57 | 0.64 |
| visual | 12 | 0.55 | 0.76 |
| hu-en-pair | 16 | 0.56 (top-10 overlap HU↔EN 0.61; dashboard and agent-evals only 0.3) | 0.70 |
| entity-mention | 3 | 0.67 | 0.67 |
| overall | 92 | 0.64 | 0.71 |

**MCP cold start.** The first `search_bookmarks` after a deploy timed out in the MCP client: the new
instance had to load the archive (28 MB) and the index (45 MB) inside that one call. The web app
already warms on page load, but the MCP didn't. Fix: after every authenticated MCP request the route
runs `after(warmBookmarkService)`, which loads both (a no-op when warm), so the client's initialize /
tools/list warms the instance before its first search. Worker `a06cc1c7` deployed with the
`translation` field; doctor relay check 10/10.

## 14. Media enrichment: which vision model (bake-off, 2026-12)

40 photo posts (20 labeled as visual eval answers + 20 random, fixed seed), one call per post (up to 4
images + post text, prompt `scripts/lib/media-enrich/schema.mjs` `img-v1`), zero data retention where a
provider offers it. Scored blind by `scripts/media-bakeoff-score.mjs` on (1) findability: a
description-only bge-m3 index of the 40, the rank of each eval query's labeled post (23 pairs, noisy
at ±0.05) and (2) a vision judge (gemini-3-flash-preview, $0.11) grading the anonymized descriptions
against the images.

| Model | Usable | MRR | top-3 | Accuracy /5 | Specificity /5 | Errors/post | $/1k posts |
|---|---|---|---|---|---|---|---|
| **DeepSeek V4.1 Flash** (reasoning off) | 40/40 | 0.57 | 74% | 4.78 | 4.72 | 0.30 | $0.40 |
| Claude Haiku 5.5 | 40/40 | 0.51 | 57% | 4.80 | 4.85 | 0.35 | $0.55 |
| GPT-6 Luna | 39/40 | 0.52 | 65% | 4.85 | 4.18 | 0.23 | $0.48 |
| Qwen 3.7 Flash (reasoning off, no ZDR provider) | 40/40 | 0.49 | 57% | 4.53 | 4.38 | 0.93 | $0.10 |
| Nemotron 3.5 Super VL (free) | 39/40 | 0.51 | 57% | 4.54 | 4.15 | 0.72 | $0 (10 s) |
| Gemini 3.1 Flash-Lite | 39/40 | 0.52 | 70% | 4.67 | 3.41 | 0.49 | $1.08 |
| GLM-5.3 Flash (reasoning mandatory) | 28/40 | 0.41 | 43% | 4.93 | 4.96 | 0.14 | $0.49 |

Pitfall: thinking models (Qwen, DeepSeek, GLM) spend the whole `max_tokens` on reasoning and return an
empty answer unless `reasoning: { enabled: false }`; GLM's endpoint refuses that. Free models are
rate-limited upstream (Gemma 4 returned 429 on every call).
**Decision:** DeepSeek V4.1 Flash, reasoning off, ZDR on, normal (not batch) pricing: about $2.7 for
the ~6.8k media posts. Qwen 3.7 Flash is the fallback if cost matters more than accuracy.

**Rollout (2 Dec 2026).** `scripts/enrich-media.mjs` described the 624 newest media posts ($0.20,
about $0.31 per 1k posts, 2.5 posts/s at concurrency 8). Then every call returned 403 "Key limit
exceeded": the OpenRouter API KEY has its own spending limit ($2 lifetime), separate from the account
balance. The runner treated that as a per-post failure and burned retries; now 401/402/403-limit end
the run without recording an attempt (exit 3), and the 6,112 bad entries were cleared.
- `sync-bge` embedded exactly 624 new vectors (14,416 → 15,040; existing parts unchanged).
- Eval gate PASS, no class moved (only 10 of the 86 visual-labeled posts were among the 624).
- Published (v80ef1d6491d6). Production checks, image-only content: "chart comparing CI runners by
  speed and cost" → the post "How goated is your CI runner?" (the chart is the content) #1 (was not in
  the top 3); "42 most recommended books infographic" #1. `get_bookmark` returns `image` with the 19
  runner names and the chart's visible text.

## 15. Videos, pausable backfill, and media kept OUT of the index for now (2 Dec 2026)

**Videos** (`scripts/enrich-video.mjs`): X's embed endpoint lists the mp4 renditions + an HLS master
(an audio-only rendition there = the video has sound). Audio comes from the SMALLEST mp4 (one fast
download, 1.6 s vs 16.7 s for ffmpeg walking the HLS audio segments), transcribed locally by
parakeet-mlx (M3 Pro: ~50× real time, $0), stored as ~30 s chunks `tr: { dur, chunks: [[sec, text]] }`.
3 frames at 20/50/80% of the ~720p mp4 (seeks read only byte ranges) + the transcript excerpt go to
DeepSeek (~$0.5/1k videos). Pipelined batches of 24, ~14–18 videos/min. About 25% of videos are silent and
~45% of the rest are music only (no sentences), so the model's spoken_topics are cleared when there is
no transcript (it invented them from the frames).

**Pausable backfill.** Both runners: Ctrl-C/kill/logout saves progress (`saveOnSignal`); a pause flag
(`npm run autosync -- media pause|resume|status`) stops them at the next post/batch; network failures
(asleep, offline) never count as a post's attempt, and 4 in a row end the run ("offline");
`--minutes` sets a time budget. The hourly launchd tick, when no sync is due, continues the backlog
(images ≤10 min, videos ≤40 min) only on AC power, online and not paused, under the sync lock.

**Gate failure → media out of the index.** With all 6,732 image descriptions joined, the eval gate
FAILED: article-title recall@10 1.0 → 0.75, hu-en-pair 0.56 → 0.44, visual 0.55 → 0.48, paraphrase
0.61 → 0.54. Generic descriptions ("a screenshot of a dark UI…") compete with real text matches,
mainly through the extra vector (max-pooled per post) and the lunr `media` field. The 624-post subset
had passed, which hid it. `MEDIA_IN_INDEX` (scripts/lib/archive.mjs, override `XB_MEDIA_INDEX=1`) is
now OFF: the builders don't join descriptions; the sidecar is still built, published, and shown (MCP
`image`, the post view). Rebuilt without media → gate PASS. Next: tune before re-enabling (weight
the media vector below the post's own, lower the lunr boosts, rerank excerpt only, or only for posts
with little text), each eval-gated; re-label the visual class with image-aware judging.

**Gentle on the laptop (2 Dec 2026).** The machine froze while the backfill, index builds and the
usual apps ran together: swap at 8.0/9.2 GB, no thermal or power limit (AC, Low Power Mode off, no
throttling recorded), and parakeet-mlx's long GPU bursts competing with WindowServer. Now: both runners
put themselves in macOS's background class (`taskpolicy -b` + nice 19, inherited by ffmpeg and
parakeet-mlx), parakeet runs 6 files at a time with `--local-attention`, audio is capped at 30 min,
concurrency is 6 fetchers / 4 describers (images: 4), each video batch waits while free memory
(`kern.memorystatus_level`) < 20% and stops after 10 min of that, the hourly backlog tick skips
below 30%, and the launchd plist sets `ProcessType Background` (next `autosync -- install`).

**Media back in the index: lunr + rerank (2 Dec 2026, afternoon).** The morning's gate failure was
mostly the eval, not the feature:
1. Every label had been judged from post TEXT only, so a post that answers through its image counted
   as a miss. `scripts/eval-label.mjs --relabel <class>` now shows the judge what the image shows
   (`IMAGE SHOWS: …`) and pools candidates from the index with AND without media (`--extra-data`).
   All draft-born classes re-labeled (visual, recommend, hu-en-pair, en-topic, paraphrase, entity).
2. The one article-title "loss" was an exact title match sitting at #9: the rerank doc put the post
   text first and cut the title off at 1,000 chars. Now the article title comes first in the rerank doc,
   and `pinVerbatimMatches` (lib/search-pipeline.ts) moves posts containing a ≥4-word query verbatim
   to the top (a pasted title or quote). Article-title MRR 0.78 → 1.00.
3. The eval is deterministic (0/92 queries differ between identical runs); a mid-day shift was the
   scheduled sync adding posts, so compare variants within one data snapshot.

| variant (same labels, same data) | recall@10 | MRR@10 | visual | recommend | en-topic | paraphrase |
|---|---|---|---|---|---|---|
| no media | 0.610 | 0.736 | 0.44 | 0.48 | 0.62 | 0.61 |
| rerank only | (earlier round) | | | | | |
| lunr 1.3/0.4 + rerank | **0.625** | **0.743** | **0.50** | **0.52** | **0.65** | 0.56 |
| lunr 0.6/0.2 + rerank | 0.598 | 0.725 | 0.57* | | | |
| + rerank excerpt only for thin posts | 0.594 | 0.724 | 0.55* | | | |

(* earlier label round.) Shipped: `DEFAULT_MEDIA_PARTS = ["lunr", "rerank"]`, accepted as the new
`eval-reference.json`. The "vector" part (one embedding per description + video transcript chunks) is
the next experiment; until it ships, transcripts are stored and shown but not searchable.

**Video quality check (2 Dec 2026, 1,265 videos in).** Descriptions: accurate and specific (right
products, what is demoed). 1,260/1,265 described; 5 deleted; 6 retryable failures. Transcripts: 30% of
videos have speech, the rest are silent or music. Two transcript problems:
1. Speech in a language parakeet doesn't know (Chinese, Japanese voice-overs) comes out as English-
   sounding nonsense. parakeet's sentence confidence separates it: nonsense 0.83–0.86, real speech
   0.98+, lyrics ~0.92. Transcripts under 0.9 mean confidence are dropped (`transcriptProblem`).
2. Background music: a few words of a song over a 51 s demo. Under 30 words/min is dropped, and the
   video description now states `speech: talk | music | none` (it sees frames + the excerpt); "music"
   drops the transcript. `trDropped` records why.
`scripts/rescore-transcripts.mjs` re-scored the 381 earlier transcripts locally (no paid calls).

**Backfill finished (3 Dec 2026).** 3,889/3,902 videos (13 new ones wait for the next run), 44 deleted,
0 retryable errors; ~$3.97 for images + videos. Transcripts: 1,118 kept, confidence p10 0.982. Lyrics
were still in: parakeet transcribes a music bed as confidently as a narrator (lyrics 0.92–0.965,
real speech 0.91–0.99), so `scripts/classify-transcripts.mjs` asked a small model "talk or music?" for
each transcript opening (20 per call, $0.018 total): 30 dropped as music, ~24 clearly lyrics and ~5
spoken voice-overs caught by mistake (their descriptions stay). Checked transcripts carry `tr.kind`.

**Video speech searchable: the "vector" part ships (3 Dec 2026).** New eval class `video-speech`: 14
known-item queries a small model wrote from what is SAID in a video, avoiding the post's own words
("how much internal code does Claude merge at Anthropic"). Same data, same labels:

| class | lunr + rerank | + vector |
|---|---|---|
| video-speech | 0.43 / 0.32 | **0.79 / 0.39** |
| visual | 0.47 / 0.83 | **0.54 / 0.86** |
| recommend | 0.52 | 0.54 |
| paraphrase | 0.47 | 0.41 |
| overall (106 q) | 0.585 / 0.696 | **0.637 / 0.720** |

Cost: 22.4k vectors (bin 23 MB), lunr 55 MB (the media fields doubled it), engine heap ~525 MB, CPU per
search ~120 ms exact / ~320 ms broad (M3 Pro), end-to-end p50 ~1 s (unchanged: model calls dominate).

## 16. Research through the MCP + sync verified end to end (3 Dec 2026)

**Sync.** A forced `auto-sync.mjs` run did the whole chain in ~3 min: pull (+4) → describe images (27)
→ videos (16, local transcription) → sync-bge → upload-r2 → relay serves the new version → heartbeat.
The image step now skips video posts when ffmpeg + parakeet-mlx are installed (the video step right
after would replace the thumbnail description: paying twice). Doctor gained an OpenRouter check
(key usage vs its own limit). The agent was reinstalled (`ProcessType Background`).

**MCP for research.** Hits carry `kind` (article/video/image/text) and up to 3 `links`; get_bookmark
returns every link, the quoted post, and for media the description, spoken topics and a timestamped
transcript excerpt. New content filters: `video`, `image`, `repo` (GitHub/GitLab/HF/npm/PyPI), `link`.
Links include the author's thread replies ("repo in the first reply"): posts with a repo link 616 →
2,003; the lunr `url` field indexes them too (eval 0.6385 → 0.6396, gate PASS). New tool
`related_bookmarks` ("more like this" from the post's own vectors: no model call, not metered,
~100 ms). The server instructions now describe a research workflow (several phrasings, filters,
get_bookmark on the best, related_bookmarks to widen, collect links, say when nothing is there).
The post view says "In the video" for videos, shows the spoken topics and a collapsible transcript.
