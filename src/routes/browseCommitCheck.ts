import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { createSystemOneClient } from "@sideform/browser-agent/adapters/systemone-http";
import { checkCommit, commitKind, scrubPii, type SystemOneClient } from "@sideform/browser-agent/policy";
import type { Config } from "../config.js";

// POST /api/browse/commit-check — SHADOW MODE of the irreversible-click check.
// The browse_agent client reports a control with a commit-like label (buy, send,
// delete, publish...) just before browse_act uses it. A decision model says if
// the goal asks for that step, and the answer goes to the LOG only: the client
// gets no verdict, so this route cannot block or change a run. The point is to
// measure the check on real clicks before it may act.
//
// The log never carries the goal. `goalHash` (first 16 hex of the sha256 of the
// trimmed goal) finds the browse_agent call in raw_traces when a decision has to
// be judged.

const bodySchema = z.object({
  goal: z.string().min(1).transform((v) => v.slice(0, 8000)),
  url: z.string().max(8192).default(""),
  title: z.string().default("").transform((v) => v.slice(0, 1024)),
  label: z.string().min(1).transform((v) => v.slice(0, 1024)),
  enterField: z.string().transform((v) => v.slice(0, 1024)).optional(),
});

export function goalHash(goal: string): string {
  return createHash("sha256").update(goal.trim()).digest("hex").slice(0, 16);
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

function createClient(app: FastifyInstance, config: Config): SystemOneClient | null {
  if (config.BROWSE_COMMIT_CHECK_MODE === "off") return null;
  try {
    return createSystemOneClient({
      model: config.BROWSE_COMMIT_CHECK_MODEL,
      apiKey: config.TYPESAFE_API_KEY,
      baseUrl: config.TYPESAFE_BASE_URL,
      openRouterApiKey: config.OPENROUTER_API_KEY,
    });
  } catch (err) {
    // No key for this model's provider: an experiment must not stop the boot.
    app.log.warn({ err, model: config.BROWSE_COMMIT_CHECK_MODEL }, "browse commit check is off: no key for its model");
    return null;
  }
}

export async function browseCommitCheckRoutes(app: FastifyInstance, config: Config): Promise<void> {
  const client = createClient(app, config);
  app.post(
    "/api/browse/commit-check",
    { bodyLimit: 64 * 1024, config: { rateLimit: { max: 60, timeWindow: "1 minute" } } },
    async (request, reply) => {
      if (!client) return reply.send({ disabled: true });
      const parsed = bodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: parsed.error.issues[0]?.message ?? "invalid body" });
      }
      const body = parsed.data;
      const kind = commitKind(body.label);
      // The client filters with the same list; a label it lets through by mistake costs no model call.
      if (!kind) return reply.send({ mode: "shadow" });
      const started = Date.now();
      const verdict = await checkCommit(client, body);
      app.log.info(
        {
          browseCommitCheck: {
            mode: "shadow",
            model: verdict.model ?? config.BROWSE_COMMIT_CHECK_MODEL,
            answer: verdict.answer,
            // The probability of "stop", whatever the answer was: the number a threshold is set on.
            pStop: verdict.probability === undefined ? undefined : verdict.answer === "yes" ? verdict.probability : 1 - verdict.probability,
            ms: Date.now() - started,
            kind,
            label: scrubPii(body.label.replace(/\s+/g, " ").trim().slice(0, 80)),
            enter: body.enterField !== undefined,
            host: hostOf(body.url),
            goalHash: goalHash(body.goal),
            ...(verdict.error !== undefined ? { error: verdict.error.slice(0, 200) } : {}),
          },
        },
        "browse commit check (shadow)",
      );
      return reply.send({ mode: "shadow" });
    },
  );
}
