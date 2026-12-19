# Showcase pipeline: decisions and traps

Moved out of `CLAUDE.md`. The pipeline is in `src/showcase/`; this file holds what the code does not explain by itself. Spec: FIR-61.

## Generation

- `showcase:generate` needs `TRACE_DATABASE_URL`, all four `S3_*` vars and a one-time `npx playwright install chromium`.
- Two rotations keep the gallery from repeating itself: themes (skip the last 10 used) and palette. The palette hint reads each recent run's accent back out of its published HTML instead of storing it at publish time: no migration, no column that can drift, and it works on every run already published. It exists because six consecutive `deepseek-v4-pro` runs shipped a warm ground with a terracotta/amber accent. The prototype skill names that axis too, but a skill rule only makes one design self-aware; it cannot see the gallery. Both halves are needed. The hint is best effort: with no recent accents the clause is dropped rather than sending "avoid: nothing".
- Every screen's HTML goes through `normalizeShowcaseHtml` before it is screenshotted and stored (one string feeds both, because the lightbox iframes the stored HTML). It adds a layered UA reset for form controls, so it only fills in where the design said nothing. Without it an unstyled `<button>` rendered with Chromium's `2px outset` border and Arial (screen `260e0d07`). The prototype/slides skills ask for the same reset; both halves are needed, since a skill rule cannot bind a model.
- `screenshotHtml` waits for `@import`ed stylesheets before reading computed styles (until they land, `.ph::before` has no content and no icon font is requested) and logs when the render-ready wait fails instead of silently degrading.

## Dry runs and previews

- `--dry-run=<dir>` is the same real turn (same theme pick, same palette avoidance), so `generate_image` still uploads to the production bucket. The four `S3_*` vars are still required: without them image generation falls back to data URLs, and the dry run would stop being the run that would have shipped. The uploaded images are orphans no delete or rescreenshot sweep ever reaches.
- A dry-run directory holds the model's raw HTML, but the PNG is rendered from normalized HTML and `publish.ts` stores the normalized string, so the directory matches what would have rendered, not byte for byte what would have published.
- Dry runs and `showcase:preview` judge screens through the same `renderAndDiagnose` pass, so they never disagree about what counts as a defect.
- `showcase:preview` is the supported preview path for hand-authored screens. A throwaway harness in `src/` launches a browser per screen and skips normalization, so its preview and the published screen can differ.

## Hand-authored runs

`showcase:ingest -- --manifest run.json` publishes hand-written screens through the same pipeline. Author screens as separate `.html` files, not JSON-escaped strings. Record the author in `model` (e.g. `claude-opus-5 (hand-authored)`) so these runs stay distinguishable in `showcase_screens`. `showcase:theme` and `showcase:image -- "prompt"` complete the loop without a server.

## The feed, pinning, deleting

- The feed paginates by app, not by screen: a screen-counted page cut apps in half, and a carousel silently grew when the visitor clicked "Show more". Older cursor formats restart the feed.
- One screen per app can be pinned as its cover. There is deliberately no way to promote an app to the front of the feed.
- `showcase:pin` and `showcase:delete` need only `TRACE_DATABASE_URL` (no S3): demanding four S3 vars to flip a boolean is how a repair command becomes unrunnable exactly when you need it.
- `showcase:delete` deletes rows only. S3 objects are served `immutable` for a year and cost nothing to keep, and keeping them makes a mis-aimed `--app` recoverable: a row can be re-inserted from surviving objects, objects cannot be re-derived from a deleted row.
- `showcase:rescreenshot` treats the HTML as the source of truth; re-uploaded PNGs go to fresh keys so caches cannot keep serving the old image.

## Publishing from the editor (`POST /api/showcase/publish`)

- The frontend rasterizes screens itself from the canvas; the route never imports Playwright. The client rasterizes un-normalized HTML while the stored HTML is normalized, so a screen with unstyled form controls can differ slightly between markup and pixels.
- Requests are serialized with an in-module busy flag (409 while one runs) rather than queued: one agent per session, and an actionable "retry" beats an open-ended wait. A publish stuck for 5 minutes is reclaimed, because the S3 client has no request timeout. The flag does not serialize across replicas.
- The publish loop is not atomic. A 502 carries `runId` and `publishedCount` so the partial app can be removed with `showcase:delete --app <runId>`. There is no unpublish route.
- The route is not authenticated; a shape-invalid `userId` is a hard 400 only to stop a trivially shaped `curl`.
