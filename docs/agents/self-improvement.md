# Self-improvement loop: memory, skills, curator, scenarios

Moved out of `CLAUDE.md`. Code: `src/ai/memory/`, `src/ai/skills/`, `src/ai/selfimprove/`, `src/analysis/scenarios.ts`. Only rationale, incidents and rules the code does not state are kept here.

## User ids

`userId` is client-supplied and only shape-checked (`isPlausibleUserId`), never authenticated (accounts change this; see `accounts-and-mcp.md`). Two deliberate stances:
- The chat route treats a shape-invalid id as absent: an older client falls back to a memory-free turn instead of 400ing.
- Routes that read or write one person's data (`/api/memory/activity`, `/api/user-skills*`) 400 on it: a low-entropy id colliding across callers (both send `"test"`) is exactly the leak to avoid, and a degraded 200 would be worse than an error.

## Persistent memory (phase 1)

- Gated by `MEMORY_ENABLED` plus a per-request `userId`; the showcase runner and old clients send none and stay memory-free.
- `MEMORY_REVIEW_PROMPT` has a focus point aimed at `target: 'memory'`: every row production had stored was `target: 'user'`, because the prompt only asked about the user, so the half of memory that compounds across sessions was never solicited.
- `turns_since_memory` counts completed replies only. `steps_since_skill` is bumped on every request, mid-turn included: bumping only on completion collapsed "every N tool steps" into "every ~N user turns".
- The background review reuses the full system prompt (cache), so it gets stubs for every tool of the turn's real tool set; otherwise an off-script call throws `NoSuchToolError`. It re-reads the memory snapshot into its user message so it cannot miss a fact saved this turn. It has its own 90 s wall-clock cap: it runs after the client disconnected, nobody else can cancel it, and it holds the full transcript (possibly multi-MB images) in memory.
- `agent_selfimprove_audit` has a row for every write; no code path changes memory without one. `review` rows are observations written on all four outcomes (saved, nothing-saved, timed-out, failed). Covering only the completed path — how it first shipped — made "the review never fires" and "the review fires and saves nothing" indistinguishable (a live session on 2026-08-15 reset both counters and produced no row for six minutes); those have opposite fixes. A throw during setup writes nothing: that review never started. `review` rows are filtered out of the user-facing activity feed (also out of its `latestId` anchor, which would otherwise hide writes from a polling client).
- Reading the instrumentation:
  ```sql
  SELECT action, count(*), max(created_at) FROM agent_selfimprove_audit
   WHERE subsystem = 'review' GROUP BY 1;
  ```
  A high `nothing-saved` share means the prompts decline, not that thresholds are too high. Lower `MEMORY_REVIEW_INTERVAL` only when reviews are not firing at all.
- The activity feed adds no new exposure for anonymous users (the chat route already lets that id read its memory). Skill rows can quote text from another user's session, since learned skills are global.
- `POST /api/memory/operations` has no LLM write filter, so it is registered only in local mode (the desktop's MCP memory tools); the hosted app answers 404.
- `npm run memory:curate` is the repair path (no hosted route or UI touches memory otherwise). It ignores the user's memory switch on purpose: removals are what an opted-out user wants.

## Self-authored skills (phase 2, `SELF_SKILLS_ENABLED`)

- Learned skills (`agent_skills`) are global, not per user: the agent serves one design domain.
- `skill_manage` is offered on normal turns; `skill_view` only to the background review.
- Curated `src/skills/*.md` are read-only to the tool. Curated always wins a name tie; a learned row shadowed by a later curated file may still be deleted (it removes only the dead DB row) but not patched.
- `patch` and `delete` require reading the exact skill in the same run; only rows with `created_by = 'agent'` can be changed, so hand-edited rows are immune to the autonomous reviewer.
- `applyPatch` requires `old_string` to occur exactly once, counting overlapping occurrences (`"aaa"` / `"aa"`).
- Store errors become model-facing strings rather than throwing mid design turn.
- The learned catalog read is cached per store instance (not one global slot) and raced against 2 s, so a slow Postgres means "no learned skills this turn", not a hung `/api/chat`. Learned skills are not slash-invocable.
- `SELF_SKILLS_GUIDANCE` is rendered only when `skill_manage` is really in the turn's tools: guidance without the tool is an instruction the model cannot act on. It exists because memory had guidance from day one and skills did not, and one learned skill over the loop's whole life is what that asymmetry bought. It asks only for patches; creation is left to the review, whose preference ladder keeps the library from filling with `fix-the-thing-2026-08-11` entries.
- The review prompts are ported verbatim from Hermes, including the do-not-capture list. The review's tool list depends on which subsystems are enabled, not which one is due; a `SELF_SKILLS_ENABLED`-only deployment must not be told memory is callable, and gets a harmless `memory` stub anyway.

## Curator (phase 3, `npm run skills:curate`)

- Pure date arithmetic with an injected clock, so thresholds are testable. Recency is the only signal; use counts never matter. Archived rows are never deleted.
- `stale` is a real grace period: out of the catalog but still loadable, and loading it revives it. Re-creating an archived agent-owned name revives that row; without that, an archived name would be unrecoverable under its own name.
- Read-only unless `--apply` (a curator that mutates by accident is worse than one that does nothing). A dry run does not even open a locking transaction, so it cannot stall production writers. An `--apply` run snapshots the whole table into the audit log first. A run that changes nothing still prints `0 transitions`: a silent success is indistinguishable from a broken run.
- Pinning, LLM consolidation and a general restore command are out of scope; do not improvise them into `curate.ts`.

## L2 scenarios

Patterns confirmed by several sessions, mined offline in `npm run analyze`, never in the chat hot path. Title embeddings are stored as `jsonb` arrays because PGlite cannot `CREATE EXTENSION vector`. `confirmations` counts distinct sessions. Scenario text goes into the review's user message, never the system prompt (cache). A scenario is offered at most twice; the counter is bumped before the LLM call so a crash still counts. The report's saved-rate split (with vs. without scenario evidence) is the number this layer is judged by.

## Custom user skills

- Per-user (`user_skills`), keyed by the same anonymous id as memory. Resolution order everywhere: curated > user > learned. A user skill may shadow a learned one, which is why loading a user skill does not mark the name as read (otherwise `skill_manage` could delete a learned skill the agent never saw).
- Slash lookup and catalog reads are raced against 2 s: the slash path fires on any message starting with `/` (a pasted `/Users/foo` reads as skill `Users`), and a stalled Postgres would hang `/api/chat`.
- Every mutating route must invalidate the 15 s catalog cache, or a disabled skill stays advertised while `load_skill` already says "Unknown skill".
- The first version registered the routes but never passed the store to `chatRoutes`, so every user skill was silently ignored. That is why `test/chat-route-user-skills.test.ts` goes over real HTTP.
