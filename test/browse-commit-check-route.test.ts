import { Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { browseCommitCheckRoutes, goalHash } from "../src/routes/browseCommitCheck.js";
import { makeConfig } from "./helpers.js";

const BODY = {
  goal: "List my files. My password: hunter2",
  url: "https://drive.example.com/files?token=abc",
  title: "Files",
  label: "Delete account of bob@example.com",
};

const answer = (choice: "yes" | "no", p: number) =>
  new Response(
    JSON.stringify({
      model: "google/gemini-decision-2-20261215",
      answers: { commit_check: { type: "choice", choice, probabilities: { [choice]: p, [choice === "yes" ? "no" : "yes"]: 1 - p }, confidence: p } },
      usage: { input_tokens: 250, output_tokens: 0 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

async function post(payload: object, overrides = {}, upstream: () => Response | Promise<Response> = () => answer("yes", 0.9)) {
  const lines: string[] = [];
  const stream = new Writable({ write: (chunk, _enc, cb) => (lines.push(String(chunk)), cb()) });
  const fetchFn = vi.fn(async (..._args: [unknown, RequestInit]) => upstream());
  vi.stubGlobal("fetch", fetchFn);
  const app = Fastify({ logger: { stream } });
  await browseCommitCheckRoutes(app, makeConfig({ BROWSE_COMMIT_CHECK_MODE: "shadow", ...overrides }));
  const res = await app.inject({ method: "POST", url: "/api/browse/commit-check", payload });
  await app.close();
  const logged = lines.map((l) => JSON.parse(l) as { browseCommitCheck?: Record<string, unknown> }).find((l) => l.browseCommitCheck)?.browseCommitCheck;
  return { res, fetchFn, logged, raw: lines.join("") };
}

afterEach(() => vi.unstubAllGlobals());

describe("POST /api/browse/commit-check", () => {
  it("is disabled by default and makes no model call", async () => {
    const { res, fetchFn } = await post(BODY, { BROWSE_COMMIT_CHECK_MODE: "off" });
    expect(res.json()).toEqual({ disabled: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("is disabled, without a boot failure, when the model's key is missing", async () => {
    const { res } = await post(BODY, { BROWSE_COMMIT_CHECK_MODEL: "jev-latest", TYPESAFE_API_KEY: undefined });
    expect(res.json()).toEqual({ disabled: true });
  });

  it("logs the decision and gives the client no verdict", async () => {
    const { res, fetchFn, logged } = await post(BODY);
    expect(res.json()).toEqual({ mode: "shadow" });
    expect(String(fetchFn.mock.calls[0]![0])).toBe("https://openrouter.ai/api/v1/systemone");
    expect(logged).toMatchObject({ mode: "shadow", answer: "yes", pStop: 0.9, kind: "delete", enter: false, host: "drive.example.com", goalHash: goalHash(BODY.goal) });
  });

  it("logs the probability of stop for a no, too", async () => {
    const { logged } = await post(BODY, {}, () => answer("no", 0.75));
    expect(logged).toMatchObject({ answer: "no", pStop: 0.25 });
  });

  it("keeps the goal, the URL query and personal data out of the log", async () => {
    const { raw } = await post(BODY);
    for (const secret of ["List my files", "hunter2", "token=abc", "bob@example.com"]) expect(raw).not.toContain(secret);
  });

  it("answers 200 and logs the error when the model fails", async () => {
    const { res, logged } = await post(BODY, {}, () => new Response('{"error":{"message":"down","code":500}}', { status: 500 }));
    expect(res.json()).toEqual({ mode: "shadow" });
    expect(logged).toMatchObject({ answer: "error" });
  });

  it("makes no model call for a harmless label and refuses a bad body", async () => {
    const harmless = await post({ ...BODY, label: "Next page" });
    expect(harmless.res.json()).toEqual({ mode: "shadow" });
    expect(harmless.fetchFn).not.toHaveBeenCalled();
    expect((await post({ goal: "x" })).res.statusCode).toBe(400);
  });
});
