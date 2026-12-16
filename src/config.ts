import { z } from "zod";
import { bareModelId, isByokProvider, isOpenCodeProvider, parseModelRef } from "./ai/modelRef.js";

/**
 * Completed user turns between background memory reviews.
 *
 * Was 10, which measured the loop in its scarcest unit: one design message
 * spans 8-12 `POST /api/chat` round-trips but exactly one completed turn, so
 * a full day of real traffic (96 requests across 18 sessions on 2026-08-13)
 * bought one or two reviews and the agent effectively never saved anything
 * it was not explicitly told to save. 4 keeps a review from riding every
 * single turn while putting one within reach of a normal session.
 */
export const DEFAULT_MEMORY_REVIEW_INTERVAL = 4;

/**
 * Accumulated tool-call steps between background skill reviews. Unchanged at
 * 15: this threshold demonstrably fires (skill reviews ran throughout the
 * 08-13 traffic) and still produced one skill total, so the skill half's
 * problem is yield, not frequency — lowering it would only buy more
 * "Nothing to save." runs. Revisit once the per-run audit rows show what
 * fraction of reviews actually decline.
 */
export const DEFAULT_SKILL_REVIEW_INTERVAL = 15;

/**
 * Distinct sessions an L2 scenario must be confirmed in before it can make a
 * background review due. 3 mirrors the "not an anecdote" bar `bucketAtoms`/
 * `extractScenarios` already apply at extraction time (min 2 sessions) with
 * one extra session of margin, since this threshold is what actually
 * triggers an LLM call rather than just naming a pattern.
 */
export const DEFAULT_SCENARIO_CONFIRM_THRESHOLD = 3;

// Exported so tests can pull the real shipped default for a given var (e.g.
// CHAT_MODEL) without hardcoding it a second time — see
// test/provider-routing.test.ts and test/provider-reasoning.test.ts.
// Blank env var == unset, for the optional account vars below.
function optionalEnvString<T extends z.ZodTypeAny>(schema: T) {
  return z.preprocess((v) => (v === "" ? undefined : v), schema.optional());
}

export const envSchema = z.object({
  PORT: z.coerce.number().default(3001),
  HOST: z.string().default("0.0.0.0"),
  // The only provider. Everything routes through OpenRouter: the chat agent,
  // VISION_MODEL/ANALYSIS_MODEL, image generation (src/services/imageGen.ts)
  // and the showcase default.
  OPENROUTER_API_KEY: z.string().min(1, "OPENROUTER_API_KEY is required"),
  // The model the design agent runs on when a request picks none. Either a
  // bare OpenRouter id or an "openrouter:"-prefixed one (see
  // src/ai/modelRef.ts's parseModelRef); the prefix is routing-internal and
  // never leaves the server. Named CHAT_MODEL rather than OPENROUTER_MODEL
  // because it identifies the chat model in general — see the loadConfig()
  // legacy alias below for the migration bridge.
  //
  // A user can pick any id in DEFAULT_MODELS per request (the composer's
  // model picker → POST /api/chat's `model`); this is the default for a
  // request that sends none.
  CHAT_MODEL: z.string().default("deepseek/deepseek-v4.1-flash"),
  // How hard the model "thinks" before answering. Only takes effect for the
  // subset of models whose family is in src/ai/provider.ts's
  // REASONING_MODEL_PREFIXES (every id in DEFAULT_MODELS is, and a test
  // gates that). Measured live against deepseek/deepseek-v4.1-flash over OpenRouter
  // (real OpenRouter calls, 2026-09): "minimal" and "high" produced
  // IDENTICAL results, both pinned at the reasoning-token budget ceiling
  // (1200/1200 and 1500/1500 tokens, ~4200 chars of reasoning either way) —
  // deepseek ignores `effort` gradations entirely over OpenRouter.
  // `reasoning.max_tokens: 200` was ALSO ignored (came back at 1501 tokens),
  // so it's not a usable lever either. The only value that actually
  // suppressed reasoning was "none" (reasoning_tokens: 0), and a
  // tool-calling turn still worked correctly under it (batch_design still
  // got called, args carried the HTML as expected). Hence the default here
  // is "none", not "minimal". An operator who points CHAT_MODEL at a family
  // where gradations DO work (e.g. anthropic/* over OpenRouter, unverified
  // here but plausible from OpenRouter's docs) can raise this back to
  // "minimal"/"low" without a code change.
  //
  // 2026-10-15: the default is "minimal" again (user decision): a deepseek
  // main chat must reason. Over OpenRouter that means the budget-capped
  // reasoning above. The browsing subagent passes an explicit "none" per
  // call, so browsing stays without reasoning.
  //
  // Scope: this reaches the chat agent only (src/ai/provider.ts's
  // createChatModel, i.e. the /api/chat route and the showcase runner) —
  // including a turn where the user picked a model in the composer.
  // Helper-role calls (ANALYSIS_MODEL, VISION_MODEL, selfimprove review,
  // user skills, prototype-link) keep the pre-existing "minimal" effort
  // regardless of this var — this was measured for the chat agent, not for
  // analysis-style tasks that want the model to actually think.
  CHAT_REASONING_EFFORT: z
    .enum(["xhigh", "high", "medium", "low", "minimal", "none"])
    .default("minimal"),
  // A CHAT_MODEL with no entry in DEFAULT_MODELS is assumed
  // vision-capable (getModels' convention below). Set this to "false" when an
  // operator points CHAT_MODEL at a text-only model: otherwise every
  // image part is handed straight to a model that cannot read it, which is
  // the one invariant src/ai/vision-messages.ts exists to hold. Only
  // "false"/"0" (case-insensitive) turn it off; absent = assume vision.
  //
  // Tri-state on purpose: `undefined` (the var was never set) is distinct
  // from an explicit `true`/`false`, because getModels() below needs to know
  // WHICH it got. Before this fix, the transform collapsed "unset" straight
  // to `true`, so an operator setting this for the DEFAULT (built-in)
  // CHAT_MODEL had no effect at all — getModels() only ever consulted this
  // value for an id that ISN'T already in DEFAULT_MODELS, and the default id
  // always is. Every other reader keeps seeing a plain boolean: getModels()
  // resolves the `undefined` case itself (falls back to the built-in
  // metadata, or `true` for a totally unlisted id) before this ever reaches
  // ModelOption.supportsVision.
  CHAT_MODEL_SUPPORTS_VISION: z
    .string()
    .optional()
    .transform((v) => {
      if (v === undefined) return undefined;
      const s = v.toLowerCase();
      return !(s === "false" || s === "0");
    }),
  OPENROUTER_IMAGE_MODEL: z
    .string()
    .default("google/gemini-3.1-flash-lite-image"),
  // Comma-separated list of origins allowed by CORS. Empty = allow any origin
  // (suitable for local development only).
  CORS_ALLOWED_ORIGINS: z.string().optional(),
  // Origins allowed as the `redirectUri` of the Mobbin OAuth flow
  // (src/routes/mobbinAuth.ts). Deliberately separate from
  // CORS_ALLOWED_ORIGINS: an unset CORS allowlist means "reflect any origin",
  // which is permissive but survivable, whereas an unconstrained redirect
  // target is an open redirect into a real OAuth flow. The two cannot share a
  // default. Unset here falls back to CORS_ALLOWED_ORIGINS, and when that is
  // empty too, to loopback only — so a deployment with neither set serves
  // nobody but a developer on localhost. Production must set one of them;
  // mobbinAuthRoutes logs a warning at boot when neither is present.
  MOBBIN_REDIRECT_ORIGINS: z.string().optional(),
  // Note: do NOT use z.coerce.boolean() here — it treats any non-empty string
  // (incl. "false"/"0") as true, so ENABLE_AGENT_LOGGING=false would not disable
  // logging. Only "true"/"1" (case-insensitive) enable it; absent/anything else
  // is false.
  ENABLE_AGENT_LOGGING: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // Local mode (Sideform Light's bundled backend, src/local/): NO server-side
  // model. Set only by loadLocalConfig(); loadConfig() drops it from the env.
  // createModel() refuses any non-BYOK model while it is on.
  SIDEFORM_LOCAL: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // BYOK custom provider (docs/specs/2026-11-13-byok-custom-provider-design.md):
  // the user's Base URL is fetched by THIS server, so by default private,
  // loopback and link-local targets are refused (src/ai/byokNetwork.ts). Set
  // "true" only for a local Ollama / LM Studio during development. Same
  // "true"/"1"-only transform as ENABLE_AGENT_LOGGING.
  BYOK_ALLOW_PRIVATE_NETWORK: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // GitHub REST access for read_design_repo/read_repo_files (src/services/
  // github.ts). Unset = unauthenticated requests only — public repos work,
  // capped at GitHub's ~60 req/hour/IP. Set a personal access token (no
  // special scopes needed for public repos; `repo` scope to also read
  // private repos the token owner can see) to raise that to 5000 req/hour.
  GITHUB_TOKEN: z.string().optional(),
  // SECURITY: by default this feature only ever reads PUBLIC repos, even
  // when GITHUB_TOKEN is set — every token-bearing request is preceded by
  // an unauthenticated visibility probe (ensurePublicRepoAccess in
  // src/services/github.ts). Without that gate, an unauthenticated route
  // backed by a token would let anyone on the internet read the token
  // owner's private repos through us. Set this to "true" ONLY for a
  // trusted, single-operator deployment that deliberately wants the agent
  // to read the token owner's own private repos. Same "true"/"1"-only
  // parsing as ENABLE_AGENT_LOGGING: z.coerce.boolean() would treat
  // "false" as true.
  GITHUB_ALLOW_PRIVATE_REPOS: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // Internet search (optional) — enables the web_search/fetch_url tools (Tavily).
  // Free tier: 1,000 credits/month (basic search = 1 credit).
  TAVILY_API_KEY: z.string().optional(),
  S3_ENDPOINT: z.string().url().optional(),
  S3_BUCKET: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_REGION: z.string().default("ru-1"),
  // Where the public reads the objects we PUT. Path-style providers (timeweb)
  // serve them straight off the S3 endpoint, which is why this stayed implicit
  // for so long — `${S3_ENDPOINT}/${S3_BUCKET}` is still the default. Cloudflare
  // R2 splits the two: its S3 endpoint (`<account>.r2.cloudflarestorage.com`)
  // only ever answers signed API calls, and public reads go through an
  // `r2.dev` subdomain or a custom domain. Set this to that domain — the bucket
  // is NOT part of the path there, so the value is a full base URL, not a host.
  S3_PUBLIC_BASE_URL: z.string().url().optional(),
  // Per-object canned ACL. Timeweb needs `public-read` on every PUT; R2 has no
  // object ACLs at all (public access is a bucket-level setting) and the header
  // is meaningless there. Set it to an empty string to omit the header.
  S3_OBJECT_ACL: z.string().default("public-read"),
  // Comma-separated public bases we no longer write to but must still READ:
  // after a provider migration, every already-published screen's HTML still
  // points its <img> tags at the old host, and `/api/showcase/image` only
  // proxies URLs on an allowlisted prefix (the bucket has no CORS — FIR-62).
  // Without this the gallery's old screens lose their images the moment
  // S3_ENDPOINT moves. Read-only: nothing ever uploads here.
  S3_LEGACY_PUBLIC_BASE_URLS: z.string().optional(),
  // Image generation is slow; a hung OpenRouter image endpoint must not hold
  // the client connection/request context open forever (see withTimeout in
  // src/ai/mcp.ts for the analogous MCP-side guard).
  IMAGE_GENERATION_TIMEOUT_MS: z.coerce.number().default(90_000),
  // Model used by structured-output (generateText + Output.object) call sites that need a real json_schema
  // response format (src/routes/userSkills.ts, src/ai/prototype-link.ts).
  // Pinned separately from CHAT_MODEL so that pointing the chat agent at a
  // model without structured-output support (or letting a user pick one)
  // cannot silently degrade these two features: without a real json_schema
  // the schema is pushed into a system message instead, which drifts out of
  // shape and throws NoObjectGeneratedError.
  STRUCTURED_MODEL: z.string().default("openrouter:deepseek/deepseek-v4.1-flash"),
  // Model for browse_task's second-opinion cascade (browseStep.ts in
  // @sideform/browser-agent/policy, cascadeStep) — a separate role from STRUCTURED_MODEL (which
  // generateTypeText still uses) because the cascade's own latency IS the
  // step's latency: it only runs after a Jev peak-probability gate has
  // already failed, so the frontend's browse loop is blocked on it.
  // Judged 2026-09-25 on the 15 hardest steps of a 47-step live corpus
  // (x2, each answer checked against the page state — speed alone picked
  // wrong once: flash-lite was fastest but clicked "Place Order" on an
  // unfinished form, which looped live): gemini-2.5-flash 27/30 correct,
  // median 0.91s / p90 1.19s; gemini-2.5-flash-lite 23/30, 0.62s / 0.79s;
  // qwen3-next-80b 20/30 with 8s timeouts; deepseek-v4.1-flash 18/30,
  // median 1.8s / p90 8s (timeouts). openai/* models (tried: gpt-6-luna,
  // 2026-09-28) 400 on every cascade call: OpenAI strict json_schema needs
  // every key in `required`, and cascadeSchema's index/text are .optional().
  // 2026-12-10: OpenRouter retired gemini-2.5-flash (404, no provider), so
  // every default that named it moved to gemini-3.5-flash-lite. The numbers
  // above were NOT re-measured for it.
  BROWSE_CASCADE_MODEL: z.string().default("openrouter:google/gemini-3.5-flash-lite"),
  // How /api/browse/step decides (browseStep.ts vs
  // browseStepUltrafast.ts, both in @sideform/browser-agent/policy). "ultrafast" is the jev-ultrafast scheme:
  // rules and current field state in the Jev questions, argmax, text from a
  // small LLM that sees the chosen field. "legacy" is the gated/cascaded
  // policy it replaced.
  BROWSE_STEP_POLICY: z.enum(["ultrafast", "legacy"]).default("ultrafast"),
  // Experiment: "on" lets the ultrafast step decision see the client's marked
  // screenshot (body.screenshot) next to the element tree. Off = unchanged.
  // Ignored (with a startup warning) when TYPESAFE_MODEL starts with "jev".
  BROWSE_STEP_VISION: z.enum(["off", "on"]).default("off"),
  // --- Trace analysis (all optional; chat server works without them) ---
  // Postgres for raw traces + analysis artifacts (Aiven: append ?sslmode=no-verify —
  // TLS-encrypted, skips CA verification of Aiven's project CA).
  TRACE_DATABASE_URL: z.string().optional(),
  TRACE_RAW_TTL_DAYS: z.coerce.number().default(14),
  ANALYSIS_MODEL: z.string().default("openrouter:google/gemini-3.5-flash-lite"),
  // QA judge (POST /api/browse/judge): decides pass/fail/inconclusive for a
  // finished QA browse run. A helper role resolved through createModel. The
  // value "off" disables the judge (the route answers { disabled: true }).
  // Trimmed; empty means the default; "off" is matched case-insensitively.
  QA_JUDGE_MODEL: z.preprocess((v) => {
    if (typeof v !== "string") return v;
    const t = v.trim();
    if (t === "") return undefined;
    return t.toLowerCase() === "off" ? "off" : t;
  }, z.string().default("openrouter:google/gemini-3.5-flash-lite")),
  // Irreversible-click check of browse_act (POST /api/browse/commit-check,
  // src/routes/browseCommitCheck.ts). "off": no model call, the route answers
  // { disabled: true }. "shadow": the decision goes to the log only; it never
  // blocks a click. There is no enforcing mode yet, on purpose: the threshold
  // has to come from real clicks first.
  BROWSE_COMMIT_CHECK_MODE: z.enum(["off", "shadow"]).default("off"),
  // Its own decision model, so that a change here does not move TYPESAFE_MODEL
  // (taste check, skill routing, image relevance). `google/...` and
  // `openai/...` go to OpenRouter; `jev-...` needs TYPESAFE_API_KEY.
  BROWSE_COMMIT_CHECK_MODEL: z.string().default("google/gemini-decision-2"),
  // Prompt suggestions (src/ai/prompt-suggestion.ts): a cheap/fast helper
  // role that predicts the user's next chat message for the input's ghost
  // text. Deliberately NOT the chat model — it runs after every agent turn,
  // so it must stay cheap, and it must not follow the composer's model pick.
  PROMPT_SUGGESTION_MODEL: z.string().default("openrouter:google/gemini-3.5-flash-lite"),
  EMBEDDINGS_API_KEY: z.string().optional(),
  EMBEDDINGS_MODEL: z.string().default("text-embedding-004"),
  // --- MCP server (optional) ---
  // Shared bearer secret gating /api/mcp (streamable HTTP) and /api/mcp/ws
  // (browser bridge). Unset = the whole /api/mcp* surface returns 503,
  // mirroring the S3 optional-feature gating pattern above.
  MCP_AUTH_TOKEN: z
    .string()
    .min(16, "MCP_AUTH_TOKEN must be at least 16 characters")
    .optional(),
  // --- Accounts (Better Auth) — all optional ---
  // Auth is ON iff BETTER_AUTH_SECRET and TRACE_DATABASE_URL are both set
  // (isAuthEnabled below). Off = every account route answers 503
  // `auth_disabled` and the app behaves exactly as it did anonymous-only.
  // Empty strings count as unset: a blank Render env var must not turn into
  // "set but invalid". Spec: docs/superpowers/specs/2026-10-04-accounts-and-remote-mcp-design.md.
  BETTER_AUTH_SECRET: optionalEnvString(z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters")),
  // Public backend origin (OAuth issuer base), e.g. https://api.sideform.pro.
  BETTER_AUTH_URL: optionalEnvString(z.string().url()),
  // Frontend origin: trustedOrigins, redirects, sign-in/consent page URLs.
  APP_ORIGIN: optionalEnvString(z.string().url()),
  // e.g. "sideform.pro" -> one session cookie for app.* and api.*. Unset =
  // host-only cookie (localhost).
  AUTH_COOKIE_DOMAIN: optionalEnvString(z.string()),
  GOOGLE_CLIENT_ID: optionalEnvString(z.string()),
  GOOGLE_CLIENT_SECRET: optionalEnvString(z.string()),
  // Both unset = emails are logged to stdout and /api/auth-config reports
  // emailEnabled:false.
  RESEND_API_KEY: optionalEnvString(z.string()),
  EMAIL_FROM: optionalEnvString(z.string()),
  // Inbound support mail (Resend Inbound -> POST /api/webhooks/resend ->
  // forwarded to SUPPORT_FORWARD_TO). On iff RESEND_API_KEY + both of these
  // are set (isSupportMailEnabled). Signing secret is the `whsec_...` value.
  RESEND_WEBHOOK_SECRET: optionalEnvString(z.string()),
  SUPPORT_FORWARD_TO: optionalEnvString(z.string().email()),
  // Resend only lets FULL-access keys read inbound mail; RESEND_API_KEY stays
  // a send-only key. When set, this key is used just to fetch received
  // messages and their attachments (falls back to RESEND_API_KEY).
  RESEND_INBOUND_API_KEY: optionalEnvString(z.string()),
  // Comma-separated recipient addresses that count as support mail.
  SUPPORT_INBOX_ADDRESSES: z.string().default("support@sideform.pro,privacy@sideform.pro"),
  // Canonical protected-resource URL of the remote MCP endpoint. Default
  // `${BETTER_AUTH_URL}/mcp` (see src/auth/settings.ts).
  MCP_RESOURCE_URL: optionalEnvString(z.string().url()),
  // OpenAI plugin-directory domain verification: served verbatim at
  // GET /.well-known/openai-apps-challenge. Blank == unset (route 404s).
  OPENAI_APPS_CHALLENGE_TOKEN: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z.string().trim().optional(),
  ),
  // Extra origins (comma list, e.g. image CDNs) the Sideform canvas MCP App
  // widget may load from / connect to, on top of the app and API origins.
  MCP_APP_RESOURCE_DOMAINS: optionalEnvString(
    z.string().refine(
      (value) => value.split(",").every((item) => !item.trim() || URL.canParse(item.trim())),
      "MCP_APP_RESOURCE_DOMAINS must be a comma list of origins",
    ),
  ),
  // --- Self-improvement loop (phase 1: persistent per-user memory) ---
  // Kill switch for the memory snapshot + `memory` tool + background review.
  // Same "true"/"1"-only transform as ENABLE_AGENT_LOGGING: z.coerce.boolean()
  // would treat "false" as true. Default false until verified live.
  MEMORY_ENABLED: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // Kill switch for phase 2 (self-authored skills: agent_skills table +
  // skill_manage/skill_view tools + the skill half of the background
  // review). Default false until the loop is verified live. Same parsing
  // as ENABLE_AGENT_LOGGING: z.coerce.boolean() would treat "false" as true.
  SELF_SKILLS_ENABLED: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // How many COMPLETED user turns between memory reviews, and how many
  // accumulated tool-call steps between skill reviews. Env-overridable
  // because the right value is a property of how a deployment is actually
  // used, not of the code: a design turn spans many `POST /api/chat`
  // round-trips but only one user turn, so the memory counter ticks in the
  // scarcest unit the loop has. Tuning that on production traffic must not
  // require a code change and a deploy. `.min(1)` because 0 would make
  // `>= interval` true on every single request and fire a full background
  // generateText per round-trip.
  MEMORY_REVIEW_INTERVAL: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_MEMORY_REVIEW_INTERVAL),
  SKILL_REVIEW_INTERVAL: z.coerce
    .number()
    .int()
    .min(1)
    .default(DEFAULT_SKILL_REVIEW_INTERVAL),
  // Kill switch for the L2 scenario layer (agent_scenarios + the review's
  // third due-source). Unlike MEMORY_ENABLED/SELF_SKILLS_ENABLED this
  // defaults ON: the layer is inert without traces and an `npm run analyze`
  // run to populate it, so leaving it on costs nothing on a deployment that
  // never mines a scenario — fetchDueScenarios just returns []. Parsed the
  // other way round from the other two flags for that reason: only the
  // literal string "false" turns it off, everything else (including unset)
  // stays true.
  SCENARIOS_ENABLED: z
    .string()
    .optional()
    .transform((v) => v !== "false")
    .pipe(z.boolean()),
  // Distinct sessions an L2 scenario needs before it can trigger a review.
  // `.min(2)` because 1 would defeat the whole point of an L2 layer — a
  // single session is exactly what the per-turn review already sees.
  SCENARIO_CONFIRM_THRESHOLD: z.coerce
    .number()
    .int()
    .min(2)
    .default(DEFAULT_SCENARIO_CONFIRM_THRESHOLD),
  // --- Vision (auxiliary vision model, optional) ---
  // Empty/whitespace = vision is off (src/services/vision.ts's
  // isVisionConfigured). Used both for analyze_image and for describing
  // images/screenshots to a text-only main model.
  VISION_MODEL: z.string().default("openrouter:google/gemini-3.5-flash-lite"),
  VISION_MAX_TOKENS: z.coerce.number().default(1200),
  VISION_TIMEOUT_MS: z.coerce.number().default(120_000),
  // --- Product analytics (PostHog, optional) ---
  // Empty/unset key = analytics fully off: createAnalyticsClient (src/analytics/
  // posthog.ts) returns a no-op, no posthog-node instance, no network calls.
  // This is the default in dev, tests and CI. The host default only matters
  // once a key is actually set — but when it does, it matters silently: the
  // wrong region's ingest endpoint answers 200 to an unknown key and drops
  // the event, so a US/EU mismatch looks exactly like a working setup with no
  // traffic. It defaults to the EU cloud because that is where this project's
  // PostHog instance lives; a US-cloud deployment must set POSTHOG_HOST.
  POSTHOG_API_KEY: z.string().optional(),
  POSTHOG_HOST: z.string().default("https://eu.i.posthog.com"),
  // --- fal.ai image ops (optional): background removal + vectorization ---
  // Unset = the whole feature is off — GET /api/models reports it via
  // imageOps so the frontend hides the buttons, and remove_background/
  // vectorize_image are dropped from the per-request tool set (chatTurn.ts).
  FAL_KEY: z.string().optional(),
  // Model ids live in env, not code, same reasoning as OPENROUTER_IMAGE_MODEL:
  // swapping the fal.ai model a deployment uses shouldn't need a code change.
  FAL_BG_MODEL: z.string().default("smoretalk-ai/rembg-enhance"),
  FAL_VECTORIZE_MODEL: z.string().default("fal-ai/recraft/vectorize"),
  // These operations are fast (5-15s) but must not hold a client connection
  // open forever if fal.ai hangs — same reasoning as IMAGE_GENERATION_TIMEOUT_MS.
  FAL_TIMEOUT_MS: z.coerce.number().default(60_000),
  // --- Cloud browser (Steel), optional: browse_* tools for the WEB build ---
  // Unset STEEL_API_KEY = the whole feature is off (routes 503, chat gate
  // drops browse_* for cloud clients). Spec:
  // docs/specs/2026-09-29-cloud-browser-steel-design.md. Zod only: this file
  // is imported by the frontend, so no SDK may enter it.
  STEEL_API_KEY: z.string().optional(),
  // Steel's free tier allows 10 concurrent sessions.
  CLOUD_BROWSER_MAX_SESSIONS: z.coerce.number().int().positive().default(5),
  // 15 min is the free-tier maximum; passed to Steel as the session timeout.
  CLOUD_BROWSER_SESSION_TIMEOUT_MS: z.coerce.number().int().positive().default(900_000),
  CLOUD_BROWSER_IDLE_MS: z.coerce.number().int().positive().default(300_000),
  // New sessions per UTC day, per userId and per IP independently.
  CLOUD_BROWSER_DAILY_SESSIONS: z.coerce.number().int().positive().default(20),
  // --- TypeSafe AI "System One" (Jev) evaluation model (optional) ---
  // Unset TYPESAFE_API_KEY = the whole feature is off (see
  // src/services/systemone.ts's createSystemOne, mirroring createEmbedder's
  // null-when-unset convention above).
  TYPESAFE_API_KEY: z.string().optional(),
  TYPESAFE_MODEL: z.string().default("jev-latest"),
  TYPESAFE_BASE_URL: z.string().url().default("https://api.typesafe.ai/v1"),
  // Jev auto-pick of a skill from the user's message, skipping the
  // load_skill round trip (src/ai/skillRouting.ts). "off" never calls Jev;
  // "shadow" calls it and logs what it would have injected, but never
  // actually injects — this is how picks get measured against real traffic
  // before they're trusted to act; "enforce" injects the pick.
  // Deliberately opt-in rather than on-by-key: this sits in the hot path of
  // every /api/chat request, and setting TYPESAFE_API_KEY must not by
  // itself add a user-facing network call to every chat turn. The mode has
  // to be turned on explicitly, deployment by deployment.
  SKILL_ROUTING_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // Browser driving mode. "manual": the chat model drives the
  // browse_* tools itself and browse_task (the Jev/Luna step loop) is NOT
  // offered. "task": the previous behavior - browse_task is offered when
  // TYPESAFE_API_KEY is set, together with the "Browser tasks" rule. One env
  // var to roll back.
  // "agent": the chat model gets ONE browser tool, browse_agent, which runs the
  // whole task in a browsing subagent (agentMode "browse") pinned to
  // BROWSE_AGENT_MODEL with reasoning off — see
  // docs/specs/2026-10-14-browse-subagent-design.md. Default since
  // 2026-10-15 (user decision).
  BROWSE_MODE: z.enum(["manual", "task", "agent"]).default("agent"),
  // The model behind the browsing subagent, for every user (also an OpenCode
  // Go user). An OpenRouter id: an OpenCode reference is a boot failure (no
  // server-side OpenCode key exists).
  BROWSE_AGENT_MODEL: z.string().default("deepseek/deepseek-v4.1-flash"),
  // One nested browse step: no first stream part within FIRST_CHUNK_MS aborts
  // the attempt and retries once; no next part within IDLE_MS errors the
  // stream. 0 disables. (WebTestBench 24.10: p90 4.5 s, one step 155 s.)
  BROWSE_STEP_FIRST_CHUNK_MS: z.coerce.number().int().min(0).default(30_000),
  BROWSE_STEP_IDLE_MS: z.coerce.number().int().min(0).default(40_000),
  // Bench-only: the browsing subagent runs on the request's allowlisted
  // `model` instead of BROWSE_AGENT_MODEL (e.g. an OpenCode Go id, with the
  // X-OpenCode-Key header). Lets bench/browse-task keep a whole QA run off
  // OpenRouter. Default false: the product behavior above stays.
  BROWSE_AGENT_FOLLOW_REQUEST_MODEL: z
    .string()
    .optional()
    .transform((v) => {
      const s = v?.toLowerCase();
      return s === "true" || s === "1";
    }),
  // OpenRouter provider slugs tried first, per model, for EVERY OpenRouter
  // call on that model (main chat, browsing subagent, helpers); other
  // providers stay as fallbacks. Format: `model=slug,slug;model2=slug`.
  // Empty = the default OpenRouter routing for all models. Measured
  // 2026-10-15 on deepseek-v4.1-flash: Together TTFT ~0.5 s and ~340 output
  // tokens/s; the default routing gave 2-5 s TTFT and ~20 tokens/s on the
  // main chat's browse_agent call (a 400-token goal took 15-20 s). Together
  // serves reasoning on and off. Cohere was first for one day (2026-10-22):
  // its cache reads cost half, but it hit the prompt cache on 3 of 7
  // identical 10K-token repeats (Together 7 of 7), and every prod row had
  // cache_read_tokens 0, so repeat calls cost ~19x more.
  OPENROUTER_PROVIDER_ORDER: z.string().default("deepseek/deepseek-v4.1-flash=together"),
  // Injecting the wrong skill wastes context and can mislead the whole
  // turn, so only a confident pick acts; everything below this falls back
  // to today's behavior (the model calling load_skill itself). Despite the
  // name, this is a PEAK PROBABILITY bar (`max(probabilities)` of pass 2's
  // winning Choice answer), not the vendor's `confidence` field — see
  // skillRouting.ts's peakProbability and RouteSkillOptions.threshold doc
  // comments. `confidence` is a deterministic function of the peak AND the
  // option count, so a fixed bar on it gets stricter as the candidate set
  // shrinks; peak probability does not move with the number of candidates,
  // which is exactly why pass 2's 3-4-item shortlist needs this rather than
  // the vendor confidence number. 0.6, not the original 0.7 (round-3
  // review): 0.7 was measured/kept from when this gated pass 1's Choice over
  // the FULL curated catalog (tens of candidates) — the same fixed-bar-on-a-
  // small-shortlist artifact this comment describes, just not yet fixed. It
  // also must NOT be reused as a Noul threshold elsewhere (the two are not
  // comparable numbers).
  SKILL_ROUTING_MIN_CONFIDENCE: z.coerce.number().min(0).max(1).default(0.6),
  // Pass 1's gate: the mean of three Noul questions ("does this turn need a
  // skill at all?"). Below this, pass 2 never runs and nothing is
  // suggested. Default is the value TypeSafe's own skill-suggestion
  // cookbook measured against (docs.typesafe.ai/cookbooks/skill_suggestion).
  SKILL_ROUTING_GATE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  // Pass 2's per-candidate "does this specific skill fit" Noul: the WINNER
  // of pass 2's Choice question — the skill actually about to be injected —
  // must clear this on its OWN per-candidate fit Noul, or nothing is
  // injected at all (a Choice is relative — it can be confident about the
  // BEST of three bad options, so the fact that pass 2 picked a winner among
  // the shortlist says nothing about whether that specific winner is any
  // good). NOT the best fit anywhere in the shortlist: a runner-up with a
  // high fit Noul does not save a winner whose own fit is low — see
  // skillRouting.ts's `winnerFit` for the value actually gated on and the
  // "gates on the pass-2 WINNER's own fit" comment above the gate itself.
  // Same cookbook-measured default as the gate.
  SKILL_ROUTING_FITS_THRESHOLD: z.coerce.number().min(0).max(1).default(0.3),
  // Wall-clock budget across BOTH Jev requests combined, enforce mode only
  // (shadow mode is fire-and-forget and uses its own, laxer, hardcoded
  // budget — see SKILL_ROUTING_SHADOW_BUDGET_MS in skillRouting.ts). Awaited
  // on the request path ahead of time-to-first-token, so it must stay small;
  // if it's hit after pass 1 already succeeded, routeSkill resolves to
  // `reason: "budget"` — pass 1's own winner is reported for measurement,
  // but nothing is injected, since it was never checked against pass 2's
  // per-candidate fit Noul (see routeSkill's pass1Budget).
  SKILL_ROUTING_ENFORCE_BUDGET_MS: z.coerce.number().positive().default(2_500),
  // --- Jev image relevance (phase 2 of the image context budget) ---
  // src/ai/imageRelevance.ts asks Jev whether a tool-result image that
  // phase 1's step-wise recency window is about to elide is still needed
  // for the CURRENT request, and — if so — spares it (see
  // docs/specs/2026-09-21-jev-image-relevance-design.md). Same
  // off/shadow/enforce shape and the same reasoning as SKILL_ROUTING_MODE
  // above: this is a per-request Jev round trip, so it must be opt-in
  // per deployment rather than switched on the instant TYPESAFE_API_KEY is
  // set. "off" is the default deliberately, and is covered by its own test —
  // SKILL_ROUTING_MODE's own history (jev-skill-routing-two-pass-shadow) is
  // a prod deployment that silently ended up in ENFORCE while everyone
  // believed it was off, because the mode was never read from config in the
  // first version and defaulted to a hardcoded value that drifted from this
  // var's intent. Reading the mode here, with its own default, and pinning
  // that default with a test, is what this repo now does everywhere Jev can
  // change behavior.
  IMAGE_RELEVANCE_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // Text budget (src/ai/text-budget.ts, docs/specs/2026-10-23-context-compaction-design.md
  // "Phase 1"): masks old, large browse_* tool outputs in the history. off =
  // do nothing; shadow (default) = compute and log/report what WOULD be
  // removed, send the history unchanged; enforce = send the masked history.
  TEXT_BUDGET_MODE: z.enum(["off", "shadow", "enforce"]).default("shadow"),
  // Estimated history size (chars / 4) below which the pass masks nothing.
  TEXT_BUDGET_START_TOKENS: z.coerce.number().int().nonnegative().default(64000),
  // Probability threshold above which a candidate's Noul ("is this image
  // still needed for what's being asked right now?") counts as a rescue.
  // 0.6 mirrors SKILL_ROUTING_MIN_CONFIDENCE's default rather than being
  // independently tuned — both read a single Noul/peak-probability value
  // over a small candidate set, and 0.6 is this repo's one measured prior
  // for "confident enough to act on" at that shape.
  IMAGE_RELEVANCE_MIN_NOUL: z.coerce.number().min(0).max(1).default(0.6),
  // Per-call budget for one evaluate() call, same shape as
  // SKILL_ROUTING_TIMEOUT_MS: this pass sits ahead of the first streamed
  // token in enforce mode, so it must stay small next to a multi-second LLM
  // turn while still giving Jev a realistic window. 1.5s, not reusing
  // SKILL_ROUTING_TIMEOUT_MS directly, because the two features are
  // deployed and tuned independently — a change to one must not silently
  // retime the other.
  IMAGE_RELEVANCE_TIMEOUT_MS: z.coerce.number().positive().default(1_500),

  // Shadow mode needs its OWN, laxer per-call cap, and this is not a
  // nicety: SKILL_ROUTING_SHADOW_BUDGET_MS exists because reusing the
  // enforce budget censored the very data shadow mode is there to collect —
  // Jev genuinely answering in 2s under load was recorded as an error, and
  // the measurement said the feature never fires. Shadow is fire-and-forget
  // and never on the TTFT path, so it can afford to wait; it still needs a
  // bound so a hung call can't pin a request's resources.
  IMAGE_RELEVANCE_SHADOW_TIMEOUT_MS: z.coerce.number().positive().default(10_000),
  // --- QuiverAI vector generation (optional) ---
  // Unset = generate_vector is dropped from the per-request tool set
  // (chatTurn.ts's gate, mirroring FAL_KEY/analyze_image's pattern) and
  // POST /api/vector/generate answers 503 — same "the feature simply isn't
  // there" contract as every other optional integration above, never a
  // required boot var.
  QUIVER_API_KEY: z.string().optional(),
  // "arrow-2" is the only model verified live against the documented
  // contract (POST /v1/svgs/generations, streaming draft/content events) —
  // see docs/specs for the trace. It reports `supported_sampling_parameters:
  // []`, so the request body must never add temperature/top_p/
  // presence_penalty for this model; kept in env (not hardcoded) so a
  // future model swap doesn't need a code change.
  QUIVER_MODEL: z.string().default("arrow-2"),
  // .url() (matching TYPESAFE_BASE_URL just below) so a typo'd or empty
  // value fails at boot with a clear zod error instead of booting fine and
  // surfacing at request time as an opaque `TypeError: Failed to parse URL`.
  QUIVER_BASE_URL: z.string().url().default("https://api.quiver.ai/v1"),
  // Measured live: a simple icon streams in ~26s, a complex illustration in
  // ~90s (arrow-2, 2026-09). 180s gives a complex generation roughly 2x
  // headroom over the slowest observed run rather than cutting it close —
  // this is a background tool call the model is told to expect takes
  // 30-90s, not a request a human is staring at, so erring long costs
  // nothing but ties up one client connection.
  QUIVER_TIMEOUT_MS: z.coerce.number().default(180_000),
  // --- Jev taste checks (generated prototype screens) ---
  // src/ai/tasteCheck.ts asks Jev whether a freshly-generated embed screen
  // (batch_design, prototype mode) exhibits one of the recognizable "AI
  // slop" patterns src/skills/frontend-design.md already tells the model not
  // to produce (gradient text, nested cards, the AI palette, ...). Same
  // off/shadow/enforce shape and reasoning as SKILL_ROUTING_MODE/
  // IMAGE_RELEVANCE_MODE above: this is a per-screen Jev round trip, so
  // TYPESAFE_API_KEY alone must not silently add it to every generation.
  // "off" never calls Jev; "shadow" calls it and logs findings without
  // feeding them back to the model; "enforce" turns findings into feedback
  // text the agent is told to act on.
  TASTE_CHECK_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // Noul probability bar, per screen per rule: at or above this, the pattern
  // counts as present. Same default as SKILL_ROUTING_MIN_CONFIDENCE/
  // IMAGE_RELEVANCE_MIN_NOUL's shared prior for "confident enough to act on"
  // on a single Noul question, not independently tuned.
  TASTE_CHECK_MIN_NOUL: z.coerce.number().min(0).max(1).default(0.7),
  // Total wall-clock budget for one runTasteCheck() call (all screens, all
  // rules, run in parallel/batched) — same TTFT-adjacent reasoning as
  // IMAGE_RELEVANCE_TIMEOUT_MS: a caller on the request/tool-result path
  // must not be held open indefinitely by a slow or hung vendor.
  TASTE_CHECK_TIMEOUT_MS: z.coerce.number().positive().default(6_000),
  // --- System One memory write filter ---
  // src/ai/memory/filter.ts asks System One, before an `add` to persistent
  // memory is written, (1) is the entry a durable fact that stays useful in a
  // future unrelated conversation, and (2) does an existing entry already
  // state the same fact. Entries live forever (no TTL), so a one-off task
  // detail saved today is injected into every prompt tomorrow. Same
  // off/shadow/enforce shape as IMAGE_RELEVANCE_MODE/TASTE_CHECK_MODE:
  // "off" never calls the vendor and never reads the snapshot; "shadow" asks
  // and logs what it WOULD drop while writing exactly as before; "enforce"
  // drops the adds it is confident about. Needs TYPESAFE_API_KEY.
  MEMORY_FILTER_MODE: z.enum(["off", "shadow", "enforce"]).default("off"),
  // An add is "not durable" when the durable Noul is BELOW this. Deliberately
  // low: only a confident "no" drops a write, and a Noul near 0.5 means the
  // model is unsure, which keeps the entry (a lost memory costs more than a
  // redundant one).
  MEMORY_FILTER_DURABLE_MIN: z.coerce.number().min(0).max(1).default(0.3),
  // An add is a "duplicate" when the duplicate Noul is AT OR ABOVE this.
  MEMORY_FILTER_DUPLICATE_MIN: z.coerce.number().min(0).max(1).default(0.7),
  // Enforce awaits the vendor inside the memory tool call, so the cap is
  // small next to a multi-second LLM turn. Fail-open on expiry.
  MEMORY_FILTER_TIMEOUT_MS: z.coerce.number().positive().default(2_000),
  // Shadow's own, laxer cap (see IMAGE_RELEVANCE_SHADOW_TIMEOUT_MS): the
  // enforce budget would censor the very latency tail shadow measures.
  MEMORY_FILTER_SHADOW_TIMEOUT_MS: z.coerce.number().positive().default(10_000),
});

export type Config = z.infer<typeof envSchema>;

// TEMPORARY MIGRATION BRIDGE: OPENROUTER_REASONING_EFFORT /
// OPENROUTER_MODEL_SUPPORTS_VISION were renamed to CHAT_REASONING_EFFORT /
// CHAT_MODEL_SUPPORTS_VISION (these vars have long meant "the chat model",
// not something OpenRouter-specific). Without this, a deployment (Render)
// still carrying the old names would fail validation the moment this code
// ships, before anyone updates its env vars. For each pair, the old name is
// used ONLY when the new name is absent/empty and the old name is actually
// set. Remove this once every deployment's env has been updated to the new
// names.
//
// OPENROUTER_MODEL -> CHAT_MODEL is bridged again. It was deliberately left
// out (and made a boot failure) while a DeepSeek-direct provider existed,
// because a bare legacy value silently meant "stay on OpenRouter" and would
// have kept the agent on the wrong PROVIDER with no error. OpenRouter is the
// only provider again, so the old name can just mean what it says.
const LEGACY_ENV_ALIASES: Array<[newName: string, oldName: string]> = [
  ["CHAT_REASONING_EFFORT", "OPENROUTER_REASONING_EFFORT"],
  ["CHAT_MODEL_SUPPORTS_VISION", "OPENROUTER_MODEL_SUPPORTS_VISION"],
  ["CHAT_MODEL", "OPENROUTER_MODEL"],
];

// A "deepseek:" model reference used to select a DeepSeek-direct provider
// that no longer exists. Left alone it would be read as a bare OpenRouter id
// and sent upstream as the literal model name "deepseek:deepseek-flash",
// which OpenRouter answers with a 404 on every single turn — a runtime
// failure for a config mistake, which belongs at boot instead.
function rejectDeepSeekModelRef(env: Record<string, string | undefined>): void {
  for (const name of ["CHAT_MODEL", "STRUCTURED_MODEL", "ANALYSIS_MODEL", "VISION_MODEL", "BROWSE_CASCADE_MODEL", "BROWSE_AGENT_MODEL", "PROMPT_SUGGESTION_MODEL", "QA_JUDGE_MODEL"]) {
    const value = env[name];
    if (value?.startsWith("deepseek:")) {
      console.error(
        `${name} is set to "${value}", but the DeepSeek-direct provider was ` +
          "removed — OpenRouter is the only provider. Use the OpenRouter id " +
          "instead (e.g. CHAT_MODEL=deepseek/deepseek-v4.1-flash).",
      );
      process.exit(1);
    }
  }
}

// The four model env vars that OpenCode BYOK (docs/specs/2026-09-18-opencode-
// byok-design.md) must never reach, and why both spellings are rejected:
//
// 1. The COLON form ("opencode-go:glm-5.3-flash", "opencode:deepseek-v4-
//    flash") is not something parseModelRef recognizes at all — only the
//    SLASH form ("opencode-go/...", "opencode/...") is a real OpenCode
//    reference (see src/ai/modelRef.ts). Left alone, a colon-prefixed value
//    would be read as a bare OpenRouter id and shipped upstream as a model
//    name that doesn't exist there — same failure shape as the "deepseek:"
//    mistake rejectDeepSeekModelRef guards above, so it gets the same
//    loud-boot-failure treatment rather than a silent 404 on every turn.
// 2. The SLASH form is a real, parseable OpenCode reference — and it is
//    STILL rejected here, for a different reason: CHAT_MODEL,
//    STRUCTURED_MODEL, ANALYSIS_MODEL, VISION_MODEL and BROWSE_CASCADE_MODEL
//    are all resolved with NO per-request user key (createModel's
//    opencodeApiKey only ever comes from the chat route's X-OpenCode-Key
//    header on a live request — see the spec's "Серверного OPENCODE_API_KEY
//    не существует"). An OpenCode model as any of these defaults could never
//    answer a single request, on any deployment, ever — that is a boot-time
//    misconfiguration, not a runtime one. CHAT_MODEL is included here (not
//    just the "helper" vars) for the same reason: there is no server-side
//    key for it either.
function rejectOpenCodeModelRef(env: Record<string, string | undefined>): void {
  const OPENCODE_COLON_PREFIXES = ["opencode-go:", "opencode:"];
  for (const name of ["CHAT_MODEL", "STRUCTURED_MODEL", "ANALYSIS_MODEL", "VISION_MODEL", "BROWSE_CASCADE_MODEL", "BROWSE_AGENT_MODEL", "PROMPT_SUGGESTION_MODEL", "QA_JUDGE_MODEL"]) {
    const value = env[name];
    if (!value) continue;
    const colonPrefix = OPENCODE_COLON_PREFIXES.find((prefix) => value.startsWith(prefix));
    if (colonPrefix) {
      console.error(
        `${name} is set to "${value}", but parseModelRef does not recognize a ` +
          `colon-prefixed OpenCode reference — OpenCode model ids use a SLASH ` +
          `prefix instead (e.g. "opencode-go/glm-5.3-flash"). Left as-is, this ` +
          "value would be silently sent to OpenRouter as a nonexistent bare " +
          "model id.",
      );
      process.exit(1);
    }
    if (isByokProvider(parseModelRef(value).provider)) {
      console.error(
        `${name} is set to "${value}", a BYOK model reference — but a BYOK ` +
          "endpoint and key exist only per browser (see " +
          "docs/specs/2026-11-13-byok-custom-provider-design.md), so this var " +
          "could never answer a request. Use an OpenRouter model here instead.",
      );
      process.exit(1);
    }
    if (isOpenCodeProvider(parseModelRef(value).provider)) {
      console.error(
        `${name} is set to "${value}", an OpenCode model reference — but there ` +
          "is no server-side OpenCode API key (OpenCode is BYOK-only; see " +
          "docs/specs/2026-09-18-opencode-byok-design.md). This var is resolved " +
          "without a per-request user key, so it could never actually answer a " +
          "request. Use an OpenRouter model here instead.",
      );
      process.exit(1);
    }
  }
}

export function loadConfig(): Config {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const [newName, oldName] of LEGACY_ENV_ALIASES) {
    if (!env[newName] && env[oldName]) {
      env[newName] = env[oldName];
    }
  }
  // Local mode is entered only through loadLocalConfig (src/local/config.ts).
  delete env.SIDEFORM_LOCAL;
  rejectDeepSeekModelRef(env);
  rejectOpenCodeModelRef(env);
  const result = envSchema.safeParse(env);
  if (!result.success) {
    console.error("Invalid environment variables:", result.error.format());
    process.exit(1);
  }
  return result.data;
}

// Accounts are opt-in: both the secret and a Postgres URL are required, since
// Better Auth's tables live in the same database as everything else.
export function isAuthEnabled(
  config: Pick<Config, "BETTER_AUTH_SECRET" | "TRACE_DATABASE_URL">,
): boolean {
  return Boolean(config.BETTER_AUTH_SECRET && config.TRACE_DATABASE_URL);
}

export function isSupportMailEnabled(
  config: Pick<Config, "RESEND_API_KEY" | "RESEND_WEBHOOK_SECRET" | "SUPPORT_FORWARD_TO">,
): boolean {
  return Boolean(config.RESEND_API_KEY && config.RESEND_WEBHOOK_SECRET && config.SUPPORT_FORWARD_TO);
}

export function parseEnvList(value: string | undefined): string[] {
  return (
    value
      ?.split(",")
      .map((item) => item.trim())
      .filter(Boolean) ?? []
  );
}

// Single place for the CORS allowlist rule shared by the cors plugin and the
// manual headers on hijacked replies: empty allowlist = allow any origin
// (local development only).
export function isOriginAllowed(
  allowedOrigins: string[],
  origin: string,
): boolean {
  return allowedOrigins.length === 0 || allowedOrigins.includes(origin);
}

export interface ModelOption {
  id: string;
  label: string;
  supportsVision: boolean;
  /**
   * True when this model only ever works with a key the USER entered in
   * their own browser — there is no server-side key for it at all (see
   * docs/specs/2026-09-18-opencode-byok-design.md, "Серверного
   * OPENCODE_API_KEY не существует"). Absent/false for every OpenRouter
   * entry, which the server can always answer for on its own. getModels()
   * never filters these out and never gates them on anything server-side —
   * there is no server-side key to gate against, so the lock icon (and
   * whether the picker is usable) is entirely a frontend decision based on
   * whether the browser has a key stored.
   */
  requiresUserKey?: boolean;
  /**
   * The model's context window, in tokens — read off
   * `openrouter.ai/api/v1/models`'s `context_length` on 2026-09-21. Optional
   * because `getModels()` can append a synthesized entry for `CHAT_MODEL`
   * when an operator points it at an id outside `DEFAULT_MODELS` (see the
   * `else` branch below); that entry has no known window, and the frontend
   * simply skips rendering the context-usage meter when this is absent
   * rather than guessing.
   */
  contextWindow?: number;
}

// The models a user may pick in the composer, with UI metadata. The first
// twelve ids are bare OpenRouter ids; the nine OpenCode BYOK entries below
// them are bare in their OWN sense too (see the central invariant in
// src/ai/modelRef.ts: bareModelId — GET /api/models, raw_traces and the
// showcase gallery's `model` column must only ever see the bare id, never an
// "openrouter:" prefix). This list powers GET /api/models (the frontend
// renders the picker from it and reads `supportsVision` to decide whether
// images may be attached), the allowlist that validates a request's `model`
// (getAllowedModels below), and the vision metadata lookup in
// src/ai/vision-messages.ts.
//
// `supportsVision` was read off openrouter.ai/api/v1/models'
// `architecture.input_modalities` (2026-09-14 for the first four, 2026-09-17
// for the five added since, 2026-09-21 for minimax/minimax-m3, 2026-09-22 for
// xiaomi/mimo-v2.6-pro and xiaomi/mimo-v2.6-flash, 2026-09-22 for
// openai/gpt-6-luna):
// tencent/hy4-preview, z-ai/glm-5.3 and z-ai/glm-5.2 are text-only, every
// other id lists "image". An operator who points CHAT_MODEL at an id that is
// NOT in this list can still do so (getModels appends it) and should set
// CHAT_MODEL_SUPPORTS_VISION if that model is text-only.
//
// `contextWindow` was read off the same openrouter.ai/api/v1/models listing
// (`context_length`) on 2026-09-21 (2026-09-22 for the two xiaomi ids and for
// openai/gpt-6-luna), for every entry including the eight OpenCode BYOK ones
// below (see the note above them for how those map to an OpenRouter id). It
// powers the frontend's context-usage meter and is otherwise inert here —
// nothing in this file reads it back.
export const DEFAULT_MODELS: ModelOption[] = [
  {
    id: "meta/muse-spark-1.3-contributor",
    label: "Muse Spark 1.3",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  {
    id: "qwen/qwen3.8-flash",
    label: "Qwen3.8 Flash",
    supportsVision: true,
    contextWindow: 1_000_000,
  },
  {
    id: "z-ai/glm-5.3-flash",
    label: "GLM 5.3 Flash",
    supportsVision: true,
    contextWindow: 1_310_720,
  },
  {
    id: "deepseek/deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  {
    id: "google/gemini-3.8-flash",
    label: "Gemini 3.8 Flash",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  {
    id: "tencent/hy4-preview",
    label: "Hy4 Preview",
    supportsVision: false,
    contextWindow: 1_048_576,
  },
  {
    id: "z-ai/glm-5.3",
    label: "GLM 5.3",
    supportsVision: false,
    contextWindow: 1_310_720,
  },
  {
    id: "openai/gpt-6-luna",
    label: "GPT-6 Luna",
    supportsVision: true,
    contextWindow: 1_050_000,
  },
  {
    id: "z-ai/glm-5.2",
    label: "GLM 5.2",
    supportsVision: false,
    contextWindow: 1_048_576,
  },
  // Ships in the picker on request, with a known caveat: on the design-agent
  // prompt this model fairly often ends a turn with reasoning only —
  // finishReason "other", zero tool calls, no visible answer. That is why
  // src/showcase/runner.ts carries an explicit EmptyHarvestError retry for it
  // and why SHOWCASE_MODEL_ID was kept off it. streamWithRetry cannot cover
  // this: it only retries BEFORE the first content chunk, and the reasoning
  // deltas are content. So a user who picks MiniMax M3 may see a turn simply
  // end with nothing — that is the model, not a broken pipeline.
  {
    id: "minimax/minimax-m3",
    label: "MiniMax M3",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  {
    id: "xiaomi/mimo-v2.6-pro",
    label: "MiMo V2.6 Pro",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  {
    id: "xiaomi/mimo-v2.6-flash",
    label: "MiMo V2.6 Flash",
    supportsVision: true,
    contextWindow: 1_048_576,
  },
  // --- OpenCode BYOK (docs/specs/2026-09-18-opencode-byok-design.md) ---
  // Nine entries, five on Go ($10/mo flat subscription) and four on Zen
  // (pay-as-you-go) — every id here is the SLASH-prefixed form
  // ("opencode-go/<id>" / "opencode/<id>") parseModelRef recognizes, kept
  // verbatim by bareModelId (see the central invariant in
  // src/ai/modelRef.ts): for these two providers "bare" and
  // "provider-qualified" are the same string, unlike the legacy
  // "openrouter:" colon form. All nine carry `requiresUserKey: true` — see
  // getModels()/ModelOption above for what that means: there is no server
  // key, so nothing here is ever filtered by config, only by whether the
  // requesting browser has stored its own OpenCode key.
  //
  // `supportsVision` here is MEASURED, not inferred. Vision on this route is
  // a property of the OpenCode /chat/completions ENDPOINT, not of the model
  // family, so the OpenRouter twin's flag (e.g. "deepseek/deepseek-v4.1-flash"
  // above) says nothing about it. Measured live 2026-09-18 against a real Go
  // key, by sending a 64x64 PNG split into a blue and a yellow half and asking
  // which side is which — a question a blind model cannot guess. Repeated 2-3x
  // per model, because a single sample lies: a first pass showed five of these
  // failing and two of those five turned out to be fine on retry.
  //
  // `true` (answered correctly): deepseek-v4.1-flash (3/3), glm-5.3-flash on
  // BOTH bases (2/2 each), kimi-k2.7-code (2/3, one flaky blank), and
  // deepseek-v4-flash-vision-exp, which OpenCode's own docs also describe as
  // accepting images billed by size.
  //
  // `false` (glm-5.3, glm-5.2, Zen's deepseek-v4-flash): 3/3 returned an
  // EMPTY completion when an image was attached — no HTTP error, no refusal,
  // just nothing. That silent shape is exactly why an unverified `true` is
  // dangerous here: it reads as a working model that has simply gone quiet.
  // With `false` the image is instead described as text by VISION_MODEL
  // (visionFallback), so the user still gets an answer.
  //
  // This is a DIFFERENT axis from providerHandlesToolResultImages
  // (src/ai/modelRef.ts), which stays false for OpenCode
  // except the verified Go model deepseek-v4.1-flash: the
  // @ai-sdk/openai-compatible integration carries a USER-attached image
  // natively but stringifies an image inside a TOOL RESULT. Both measurements
  // hold at once, and the smoke above confirms the user-attachment half.
  //
  // `contextWindow` for these eight: OpenCode has no OpenRouter listing of
  // its own (it isn't an OpenRouter id at all — see the slash-prefix note
  // above), so each value is the underlying model's window read off its
  // OpenRouter twin instead — e.g. "opencode/kimi-k2.7-code" takes
  // moonshotai/kimi-k2.7-code's context_length, since OpenCode is just a
  // different endpoint onto the same base model, not a different model.
  {
    id: "opencode-go/deepseek-v4.1-flash",
    label: "DeepSeek V4.1 Flash · Go",
    supportsVision: true,
    requiresUserKey: true,
    contextWindow: 1_048_576,
  },
  {
    id: "opencode-go/deepseek-v4-flash-vision-exp",
    label: "DeepSeek V4 Flash Vision · Go",
    supportsVision: true,
    requiresUserKey: true,
    contextWindow: 1_048_576,
  },
  {
    id: "opencode-go/glm-5.3-flash",
    label: "GLM 5.3 Flash · Go",
    supportsVision: true,
    requiresUserKey: true,
    contextWindow: 1_310_720,
  },
  {
    id: "opencode-go/glm-5.3",
    label: "GLM 5.3 · Go",
    supportsVision: false,
    requiresUserKey: true,
    contextWindow: 1_310_720,
  },
  {
    id: "opencode-go/glm-5.2",
    label: "GLM 5.2 · Go",
    supportsVision: false,
    requiresUserKey: true,
    contextWindow: 1_048_576,
  },
  {
    id: "opencode/deepseek-v4-flash",
    label: "DeepSeek V4 Flash · Zen",
    supportsVision: false,
    requiresUserKey: true,
    contextWindow: 1_048_576,
  },
  {
    id: "opencode/glm-5.3-flash",
    label: "GLM 5.3 Flash · Zen",
    supportsVision: true,
    requiresUserKey: true,
    contextWindow: 1_310_720,
  },
  {
    id: "opencode/kimi-k2.7-code",
    label: "Kimi K2.7 Code · Zen",
    supportsVision: true,
    requiresUserKey: true,
    contextWindow: 262_144,
  },
  // Unlike every other OpenCode entry above, this `supportsVision` was NOT
  // measured live against a real key — nobody has run the blue/yellow-PNG
  // smoke (see the block comment above) against Zen's minimax-m3 yet. Left
  // conservatively `false`: the cost of a wrong `false` is just a
  // VISION_MODEL text description of the image (visionFallback still
  // answers), while a wrong `true` would silently return an empty
  // completion the way glm-5.3/glm-5.2/Zen's deepseek-v4-flash did before
  // they were measured. Do NOT flip this on the evidence of the OpenRouter
  // twin "minimax/minimax-m3" above: per the block comment, vision here is a
  // property of the OpenCode ENDPOINT, not of the model family, and those
  // three silent failures are all models whose OpenRouter twins read as
  // vision-capable. Only the blue/yellow-PNG smoke against a real Zen key
  // may raise this to `true`.
  {
    id: "opencode/minimax-m3",
    label: "MiniMax M3 · Zen",
    supportsVision: false,
    requiresUserKey: true,
    contextWindow: 1_048_576,
  },
];

// Full model list for a config: the built-in models, plus the active
// CHAT_MODEL (bare, provider prefix stripped) when an operator has pointed
// it at something outside the list (and any model a showcase/CLI run
// overrides to, which is looked up here for its vision metadata). A model
// without built-in metadata is labelled by id and assumed vision-capable
// unless CHAT_MODEL_SUPPORTS_VISION says otherwise.
//
// CHAT_MODEL_SUPPORTS_VISION is applied whenever it is EXPLICITLY set
// (!== undefined) — including when CHAT_MODEL matches a built-in
// DEFAULT_MODELS entry, which it does for the shipped default. Before this
// fix the flag only ever reached a freshly-synthesized entry (the `else`
// branch below), so an operator setting CHAT_MODEL_SUPPORTS_VISION=false for
// the default model had zero effect: the built-in `supportsVision: true`
// always won. `undefined` (never set) still defers to the built-in metadata
// unchanged, or `true` for a totally unlisted id — same as before.
export function getModels(config: Config): ModelOption[] {
  const byId = new Map<string, ModelOption>();
  for (const model of DEFAULT_MODELS) byId.set(model.id, model);
  const chatModelId = bareModelId(config.CHAT_MODEL);
  const builtin = byId.get(chatModelId);
  if (builtin) {
    if (config.CHAT_MODEL_SUPPORTS_VISION !== undefined) {
      byId.set(chatModelId, {
        ...builtin,
        supportsVision: config.CHAT_MODEL_SUPPORTS_VISION,
      });
    }
  } else {
    byId.set(chatModelId, {
      id: chatModelId,
      label: chatModelId,
      supportsVision: config.CHAT_MODEL_SUPPORTS_VISION ?? true,
    });
  }
  return [...byId.values()];
}

// The model selected by default when a client sends no override. Bare
// (provider prefix stripped) — see the central invariant above.
export function getDefaultModel(config: Config): string {
  return bareModelId(config.CHAT_MODEL);
}

// Ids a request's `model` field may name — exactly what GET /api/models
// reports, so the picker can never offer something the chat route refuses.
// An unknown id is NOT a 400: src/routes/chat.ts ignores it and runs the
// default instead. A client cached before a list change still posts its old
// stored selection, and erroring would break every one of its turns until it
// reloads — a turn on the default model is the harmless outcome.
export function getAllowedModels(config: Config): string[] {
  return getModels(config).map((model) => model.id);
}
