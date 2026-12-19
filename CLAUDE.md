# Project Guidelines

More detail, moved out of this file:
- `docs/agents/showcase.md` — showcase pipeline: storage quirks, dry runs, pinning/deleting, hand-authored runs, the public publish route.
- `docs/agents/self-improvement.md` — persistent memory, self-authored skills, the curator, the L2 scenario layer, custom user skills.
- `docs/agents/accounts-and-mcp.md` — Better Auth, desktop sign-in, remote MCP, the editor bridge, the canvas widget, hardening notes.

## Imports

Use `.js` extensions in relative TypeScript imports (`import { foo } from "../config.js"`): `moduleResolution: "NodeNext"` + ESM requires it.

## Agent runs: local backend only, never production

Run every series of agent turns — browse/QA/bug-hunt runs, benchmarks, eval loops, anything that writes traces — against a locally started backend, not the production service on Render. Give it an empty `TRACE_DATABASE_URL` (or its own Neon branch), not the production database. `VITE_AI_API_URL` from Infisical points the frontend and desktop at production, so override it to the local port before the run. One short check of a deploy on production is fine; a series is not.

Why: in October 2026 this service used 4.93 GB of Render bandwidth, 4.82 GB of it service-initiated (HTTP responses were only 116 MB, so not a DDoS). The hourly peaks matched our own `browse` runs (27.10, 06–09 UTC: about 1.4 GB in 3 hours). Each browse step sends the full history out twice: to the LLM provider (with screenshots) and to Neon as a `raw_traces` row (~200 KB per step). To check: the service's `bandwidth_usage` metrics against `raw_traces` bytes per hour and `agent_mode`.

## Scripts that write to live systems

- `showcase:generate`, `showcase:ingest`, `showcase:replace-html`, `showcase:rescreenshot`, `showcase:reencode`, `showcase:pin`, `showcase:delete` write to the live showcase Postgres and/or S3 bucket, i.e. the public homepage. Use their `--dry-run` where they have one.
- `showcase:generate --dry-run=<dir>` publishes no screens, but `generate_image` calls in that turn still upload to the production bucket (orphans no cleanup ever reaches). That is deliberate: a dry run must be the run that would have shipped.
- `memory:curate` and `skills:curate` act on the database `TRACE_DATABASE_URL` points at. `skills:curate` is read-only unless `--apply`.
- `npm run evals:run` spends real tokens; manual only, never CI.

## Testing

- Build the app with `buildApp(config, { logger: false })` from `src/app.ts`, never `src/index.ts` (it reads env and listens). Build the config with `test/helpers.ts` → `makeConfig()`. Tests need no API keys or network.
- Mock the LLM with `vi.mock` of `src/ai/provider.js` returning `MockLanguageModelV4` from `ai/test` (the V3 mock goes through an adapter and hides the real V4 prompt shape); mock `src/ai/mcp.js` the same way.
- The chat route uses `reply.hijack()`, so `app.inject()` does not return the stream: use `app.listen({ port: 0 })` + `fetch` and read the SSE body. Before writing a chat-route test reuse `test/chatHarness.ts` and `test/chatMocks.ts`. `chatMocks.ts` must never import `src/`, or the provider mock loads circularly; each test file keeps its own literal-path `vi.mock(...)`.
- Lint forbids conditionals in tests. To narrow a discriminated union, use `assert()` from `test/helpers.ts` right after the `expect()` that pins the branch. `test/showcase-screenshot.test.ts` disables the rule file-wide because its "no Chromium" skip is real.
- The test duplication baseline (`npm run check:dup:tests`, `test-dup-baseline.json`) only goes down; `--update` never raises it, raising is a hand edit reviewers see. Helpers hide mechanics; `expect` stays in the test body unless the helper is named `expect*`.
- CI retries a failed test once and reports flakes to the step summary. The built-in `json` reporter exposes no retry info; only a custom reporter (`scripts/flakyReporter.ts`) sees it.
- Mutation testing (`npm run test:mutation`) is manual (`workflow_dispatch`). `thresholds.break` stays unset until a full-scope run has been observed.
- `test/system-prompt-pin.test.ts` pins `buildSystemPrompt` byte hashes for prompt caching. Change those hashes only on a deliberate prompt change.

## Cross-repo contracts

- Client-executed tools must have no `execute` in `penTools`; `test/tools-contract.test.ts` pins this and the name list (hardcoded; this repo's CI never checks out pen-editor). Adding or removing a tool: land the schema here on `main` first, then the frontend handler, back-to-back. pen-editor's `contract` job checks out this repo's `main` at run time, so between the merges it is red for every pen-editor push; backend-first keeps that gap short and lets the handler pass first try.
- The selectable model list (`DEFAULT_MODELS`) is read out of this checkout by pen-editor's `modelContract.test.ts`: land a list change here first.
- `src/mcp/toolAnnotations.ts` is mirrored by pen-editor-desktop's tool manifest (`destructiveHint` must match). The `design-system` guideline's "new screens = embed" note must match the frontend `staticTools.ts` copy byte for byte.
- The browse step policy, cloud-browser controller, QA judge prompt and trace format live in `@sideform/browser-agent` (`github:dan-rozhkov/browser-agent#<tag>`). Change them there, then bump the tag. Renovate opens bump PRs for this package only: patch bumps automerge on green CI; minor bumps are breaking in 0.x and need a human.

## Chat model providers

OpenRouter (default, server key), OpenCode (BYOK) and a custom OpenAI-compatible endpoint (BYOK, `byok/<modelId>`). Specs: `docs/specs/2026-09-18-opencode-byok-design.md`, `docs/specs/2026-11-13-byok-custom-provider-design.md`.

- A DeepSeek-direct branch existed for one day and was removed: it never passed a live smoke and diverged silently from OpenRouter (always-on thinking, tool-result images flattened to base64 text, no structured outputs). Those lessons are why the OpenCode route is deliberately narrow.
- Never `split(":")` a model reference: OpenRouter ids contain their own colons (`openai/gpt-4o:extended`).
- What a client sends back must round-trip. `bareModelId` strips only the legacy `openrouter:` prefix; an OpenCode slash prefix is part of the id. Strip it and the next request routes to OpenRouter under a model name that does not exist there, with no error anywhere.
- An id outside the allowed list is ignored, not 400'd: a client cached before a list change still posts its old selection, and erroring would break every turn until it reloads.
- `REASONING_MODEL_PREFIXES` is an allowlist and drifts silently: an id outside it gets no reasoning cap (how the agent once ended up thinking before every reply). `test/provider-routing.test.ts` gates the defaults against it.
- `CHAT_REASONING_EFFORT` follows the chat agent, not the absence of an override: a user-picked model arrives as a `modelOverride`, so the chat route and showcase runner pass `{chatAgent: true}`.
- Server-side model env vars must never be a `deepseek:`, OpenCode or `byok/` reference (loud boot failure): there is no server OpenCode key, and helper roles stay on OpenRouter.
- `STRUCTURED_MODEL` stays pinned separately so a chat model without `json_schema` support cannot silently degrade structured calls into `NoObjectGeneratedError`.
- The OpenCode key and BYOK credentials belong to the user and arrive only as headers (`X-OpenCode-Key`, `X-BYOK-Base-URL`, `X-BYOK-Key`), never in the body: the body is written to `raw_traces`. Every such header must be in `src/plugins/cors.ts` `allowedHeaders`, or the preflight kills it.
- BYOK makes our server fetch a client-supplied URL, so `src/ai/byokNetwork.ts` guards it twice (URL parse + connect-time DNS check). `BYOK_ALLOW_PRIVATE_NETWORK=true` is for local dev only.
- OpenCode traps found by reading `node_modules`, both silent: `@ai-sdk/openai-compatible` majors are offset from `ai`'s (v3 pairs with `ai` 7), and a `User-Agent` on the provider config is overwritten by `ai`'s own, so required headers are forced in a `fetch` wrapper. Only `/chat/completions` models work (`OPENCODE_CHAT_COMPLETIONS_MODELS` allowlist): the other endpoint families answer with junk, not an error. An `opencode.ai` BYOK base needs `x-opencode-session` (`MissingSessionID` otherwise).
- Tool-result images are a separate axis from "can the model see" (`providerHandlesToolResultImages`): `@ai-sdk/deepseek` stringified them into megabytes of base64 text with no error. The axis is true only for OpenRouter and the one OpenCode id verified live.

## AI SDK 7: easy to undo by accident

- The system prompt travels only as `instructions` (`cachedSystemPrompt(system)` carries the Anthropic cache breakpoint). Never use `allowSystemInMessages`; it would also reopen the hole where a client-sent system message reached the model. `test/anthropic-cache.test.ts` pins the wire body.
- `usage` on a result is the sum over all steps. Analytics, `raw_traces`, the `[tokens]` log and the context meter deliberately report the last step. Do not "simplify" them to `usage`.
- A tool-result image must carry a full `image/<sub>` mediaType; the OpenRouter provider only emits `image_url` for `startsWith("image/")`. `vision-messages.ts` must keep recognising both SDK generations (stored histories and old clients).
- Tests that feed deprecated aliases through the real SDK set `globalThis.AI_SDK_LOG_WARNINGS = false` for their duration.
- `@ai-sdk/mcp` 2 defaults to `redirect: "error"`; the Mobbin client sets `"follow"`.
- `@openrouter/ai-sdk-provider` is pinned exactly and patched (`patches/`, `postinstall: patch-package`): 3.1.0 left `reader.cancel()` rejecting unhandled on client disconnect and killed the server (`tsx watch` does not restart a crashed process). When bumping, check whether upstream fixed it and delete or regenerate the patch (`npx patch-package @openrouter/ai-sdk-provider`). `test/openrouter-stream-cancel.test.ts` is red without it. `src/abortRejectionGuard.ts` absorbs only unhandled AbortErrors; everything else still crashes.

## Prompt caching

The provider's prefix cache is why these rules exist: anything that changes the system prompt or the middle of the history per request breaks it.
- Varying data (canvas context, memory snapshots during review, scenario text) goes into user messages, never the system prompt.
- Slash skills are injected as a synthetic tool-call + tool-result pair before the last user message.
- With no learned or user skills, the system prompt must render byte-identical to before those features existed (pinned by tests).
- Image descriptions are cached so their text stays byte-identical across turns.

## Traces and analytics

- When `TRACE_DATABASE_URL` is set, `raw_traces` holds unsanitized session content (minus base64 images, which were 94% of its bytes and are replaced by size markers). Only it does.
- The TTL is enforced by the server's daily prune. `npm run analyze` used to be the only enforcement, i.e. none, since that job is not scheduled anywhere (found 2026-09 with Neon at 489 MB of a 512 MB quota). `npm run traces:prune` deletes and `VACUUM`s; a plain `DELETE` does not hand the space back.
- Production installs without `tsx` run `npm run analyze:dist`.
- `src/analysis/` (LLM analysis of traces) and `src/analytics/` (PostHog event counting) are unrelated despite the names.
- Analytics hard rule: no PII. Never send prompt text, message or document content, emails or raw error messages — only enums, ids, counts, durations, model names and coarse error categories. `test/analytics.test.ts` asserts this for the chat route. `capture()` must never break a request path.

## Configuration

- `src/config.ts` validates env with zod and must stay zod-only; the server exits on missing required vars. Blank optional vars count as unset.
- Postgres features share `TRACE_DATABASE_URL`; there is deliberately no second database var, since a second URL pointing elsewhere would silently split the schema.
- Migrations also run at server startup (failures logged, not fatal). Before that, a route selecting a migration-added column would 500 until someone ran a CLI by hand.
- Several pieces keep state in process memory and assume a single backend instance: the MCP bridge session registry, bridge tickets, the cloud journal token map, the showcase publish busy flag, browse-trace daily caps.

## Showcase

- Never hand-roll the system prompt or tool set: the runner uses `prepareChatTurn`, shared with `/api/chat`, or the showcase advertises an agent that differs from the one users get. Client-executed tools get "unavailable" stubs (otherwise the first such call stalls the run); `get_screenshot` is removed rather than stubbed.
- Object storage is not path-style. Take public URLs from what the upload returns, never by concatenating endpoint + bucket + key. On R2 `S3_OBJECT_ACL` must be empty, and `S3_LEGACY_PUBLIC_BASE_URLS` must list every base we used to write to, or the back catalogue silently loses its images.
- No named inner functions inside `page.evaluate`: the bundler emits a `__name` helper that does not exist in the page, and the whole evaluate rejects. This degraded every screen of a run to fallback fonts and blank icons, twice.
- Every new defect goes into `probes/showcase-mobile.md` so the next `/improve-design-agent` loop re-checks it.
- `POST /api/showcase/publish` is not authenticated; the required `userId` is a speed bump, not a boundary. It is the only internet-reachable write to the public homepage.

## Local mode (Sideform Light, `SIDEFORM_LOCAL=1`)

Spec: `docs/specs/2026-11-16-sideform-light-local-mode.md`. There is no server-side model in local mode.
- A route Light needs must be registered in `buildLocalApp` and covered in `test/local-mode.test.ts`; everything else is 404 there.
- A new server-model helper on a path a browser/browse turn reaches must be gated off by `loadLocalConfig` (or `SIDEFORM_LOCAL`).
- `dist-local/server.mjs` must run with plain `node` in a directory with no `node_modules`. Packages in the unreachable import graph are stubbed to throw; a new native dependency must be added to that stub list or kept out of the graph. CI runs `build:local` and `smoke:local`.

## Browse

- The browse subagent always runs on `BROWSE_AGENT_MODEL`, never the user's chat model, except a `byok/` model that arrived with its headers. `BROWSE_MODE` defaults to `agent` since 2026-10-15; `manual` is the rollback.
- Cloud `startJournal` never creates a Steel session (it would bill one for runs that may never open a page).
- Public browse traces carry `ownerHash`, never the raw `userId`: an anonymous userId is a credential on other routes. The trace UUID is the read capability; there is no TTL yet.

## Agent evals (`src/evals/`)

Spec: `docs/specs/2026-10-20-agent-evals-design.md`. The LLM is OpenCode Go, never OpenRouter (`src/evals/fetchGuard.ts` rejects `openrouter.ai` during a run). The key `OPENCODE_GO_API_KEY` is read only by `src/evals/run.ts`; never add it to `src/config.ts` (no server-side OpenCode key by design). Reuse the showcase runner's emulated client tools, never copy them. No retry inside a trial: a flake is a failed trial, so pass^k sees it. An incident-sourced task is never softened.
