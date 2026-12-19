# Accounts, desktop sign-in and MCP

Moved out of `CLAUDE.md`. Specs: `docs/superpowers/specs/2026-10-04-accounts-and-remote-mcp-design.md`, `2026-10-20-desktop-sign-in-design.md`, `2026-10-05-mcp-app-canvas-widget-design.md`, `2026-07-23-mcp-server-design.md`.

## Accounts (Better Auth)

- Auth is on only when `BETTER_AUTH_SECRET` and `TRACE_DATABASE_URL` are both set. The frontend honours `enabled` only on a page whose origin equals `APP_ORIGIN`, so the same build on another host stays anonymous.
- Actor rule: a route that takes a user id must go through `resolveActor` / `requireUserId`, never read `body.userId` itself. A valid session cookie always wins over a body id.
- `better-auth` and `@better-auth/*` are pinned exactly and move together. `npm install` needs `--legacy-peer-deps` (an optional zod 4 peer); CI uses the lockfile.
- `mcp()` is the OAuth provider; never add `oauthProvider()` next to it.
- Better Auth never migrates at runtime. The schema is the committed `016_auth.sql`, generated from the library's own planner. Changing plugins or bumping Better Auth means a new numbered additive migration, never an edit to 016; `test/auth-migration.test.ts` fails until the planner plans nothing. Migrations 017–021 belong to an abandoned feature and stay as applied history (022 drops what they created).
- A new table keyed by the anonymous client id must be added to `CLAIM_TARGETS`, or claiming and account deletion miss it.
- Credentials (CORS) only for origins in `CORS_ALLOWED_ORIGINS` or `APP_ORIGIN`. Hijacked SSE replies must add `credentialHeaders` by hand.
- Better Auth skips its Origin/CSRF check under `NODE_ENV=test`, so that check is not testable here.
- DCR: loopback-only `http` redirect URIs without `application_type` get `"native"` added, because RFC 7591 defaults to `web` and Better Auth then rejected the loopback redirects of Claude Code, Cursor and the MCP SDK.
- Account deletion does not touch S3 objects. Trace cleanup runs detached after the response, since `raw_traces` has no `user_id` index.
- Known limits: claim-anon has no proof of possession of the anon id (accepted risk). After a merge an account may exceed per-owner caps; data stays, new inserts are rejected.

## Desktop sign-in

`desktop-token` creates no session, only a 3-minute one-time row bound to the PKCE challenge. `desktop-exchange` consumes the token first (a wrong verifier burns it) and only then creates the desktop's own session, so a browser sign-out leaves the desktop signed in. Every failure is the same 400. The one-time-token plugin's public verify endpoint would skip PKCE, so it is disabled and the `/api/auth/*` catch-all 404s it on the normalized path.

## Hardening notes (2026-10)

- API keys: `/mcp` verifies on every request, so the plugin's 10 requests/day default is replaced by `API_KEY_RATE_LIMIT`; a rate-limited key answers 429, never the OAuth 401.
- `session.cookieCache` is on for 5 minutes, so a sign-out takes up to 5 minutes to show on cookie routes. The editor bridge bypasses the cache and re-checks the session before every routed call and every 60 s.
- Client IP for Better Auth's rate limiter comes from Fastify's `request.ip` (XFF trusted only from a private peer, as on Render), so a client header cannot spoof it.
- OAuth access tokens are stateless JWTs: revoking a connected agent does not kill a token already issued, hence the 15-minute TTL.

## Inbound support mail

MX points at Resend Inbound; the webhook carries metadata only, so the full message is fetched and forwarded to `SUPPORT_FORWARD_TO`. Message bodies are never logged.

## MCP

- `/mcp` is the account-scoped endpoint (API key or OAuth); `/api/mcp` is the legacy one (static `MCP_AUTH_TOKEN`, owner `null`). An invalid `sf_` key falls through to the OAuth check so every 401 carries the same `WWW-Authenticate` challenge.
- `MCP_AUTH_TOKEN` unset: outside production the server makes a per-process token, allows loopback callers only and publishes it to `~/.pen-editor/mcp.json` (reused across `tsx watch` restarts so a connected tab keeps working). In production `/api/mcp*` answers 503: the loopback check does not hold behind a same-host reverse proxy, where every internet request looks like loopback.
- `VITE_MCP_WS_TOKEN` is baked into the public JS bundle at build time. Never set it on a publicly deployed frontend: every visitor's tab would register as a bridge session anyone with the token can drive.
- Connecting Claude Code locally: read the token from `~/.pen-editor/mcp.json` (written by `npm run dev`), or set an explicit one:
  ```bash
  export MCP_AUTH_TOKEN=$(openssl rand -hex 24)   # add to .env, then restart `npm run dev`
  claude mcp add --transport http pen-editor http://localhost:3001/api/mcp \
    --header "Authorization: Bearer $MCP_AUTH_TOKEN"
  ```
  With an explicit token, also start the editor with `VITE_MCP_WS_TOKEN=$MCP_AUTH_TOKEN` so a tab is connected.
- Only the curated skills are exposed over MCP (learned and user skills need an identity an MCP session lacks). The curated skills are written for the full chat agent, so `list_skills`/`load_skill` flag tools a skill mentions that this surface lacks, including tools never declared here (Mobbin, `web_search`, `fetch_url`); otherwise a skill built only on outside tools would look fully usable. `prototype`, `slides` and `research` are always flagged as policy-dependent.
- MCP instructions push embed-first. The top-level-embed check on `batch_design` is a cooperative-model guard, not a security boundary (`R()`, `C()`, `M()` bypass it).
- Bridge owner isolation: a call only reaches sessions with the identical owner; a user never reaches a legacy or another user's tab. The registry is in process memory (single instance).
- Two-phase ack gives exactly-once failover between a user's tabs. Never send an unknown message type carrying a pending id to an old frontend/backend pair: old backends reject it.
- Canvas widget bridge tickets are in memory, single use, 120 s (single instance). The ticket path skips the Origin check on purpose: sandbox origins are host-specific and a ticket is never attached ambiently, so there is no CSWSH.
- `@modelcontextprotocol/ext-apps` stays on 1.x: 2.x needs the v2 SDK packages and zod 4. The frontend must use the same 1.x.
