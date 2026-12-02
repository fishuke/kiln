import { FakeHarness, type FakeScript } from "@kiln/harness";
import { describe, expect, it } from "vitest";
import { createTestKiln } from "./testing";

const kilnWith = (script: FakeScript) => {
  const harness = new FakeHarness(script);
  const { kiln } = createTestKiln({ preview: false, harness: () => harness });
  const sha = kiln.defs.list()[0]!.appliedSha!;
  return { kiln, harness, sha };
};

describe("session runs (ADR-021)", () => {
  it("keeps a session's sandbox for its next run and resumes Claude's session there", async () => {
    const { kiln, harness, sha } = kilnWith(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      if (!ctx.opts.resume) {
        await ctx.opts.sandbox.writeFile(`${dir}notes.txt`, "first turn");
        ctx.emit({ type: "session", id: "claude-1" });
        return { summary: "started" };
      }
      return { summary: `resumed ${ctx.opts.resume}: ${(await ctx.opts.sandbox.readFile(`${dir}notes.txt`)) ?? "no notes"}` };
    });
    const turn = (prompt: string, resume?: string) =>
      kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt, push: false, session: { key: "wi_1", ...(resume ? { resume } : {}) } });

    const first = await turn("fix the login");
    expect(first.status).toBe("succeeded");
    expect(first.harnessSessionId).toBe("claude-1");
    const second = await turn("and the footer", first.harnessSessionId);
    expect(second.summary).toBe("resumed claude-1: first turn");
    expect(harness.started[1]!.sandbox.id).toBe(harness.started[0]!.sandbox.id);

    // Once the session is released its sandbox is gone: the next run starts cold, without resuming.
    await kiln.runs.releaseSession("wi_1");
    const third = await turn("one more", "claude-1");
    expect(harness.started[2]!.sandbox.id).not.toBe(harness.started[0]!.sandbox.id);
    expect(harness.started[2]!.resume).toBeUndefined();
    expect(third.summary).toBe("started");
  });

  it("asks the agent's question as a gate and gives the agent the answer", async () => {
    const { kiln, sha } = kilnWith(async (ctx) => {
      const answer = await ctx.opts.onQuestion!(
        { questions: [{ question: "Which color?", header: "Color", options: [{ label: "Blue" }, { label: "Green" }] }] },
        new AbortController().signal,
      );
      return { summary: JSON.stringify(answer) };
    });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Paint it",
      body: "",
      source: { provider: "linear", issueId: "i1", sessionId: "as1" },
      requester: "a@acme.test",
    });
    const running = kiln.runs.execute({
      factory: "webapp",
      sha,
      agent: "foreman",
      prompt: "paint",
      push: false,
      workItem: wi,
      session: { key: wi.id },
      ask: true,
    });
    let gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0];
    for (let i = 0; !gate && i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0];
    }
    expect(gate).toMatchObject({
      kind: "question",
      title: "Which color?",
      questions: [{ question: "Which color?", type: "single_select", options: ["Blue", "Green"] }],
    });
    await kiln.gates.decide(gate!.id, { decision: "answer", answer: "Green", by: "a@acme.test", via: "linear" });
    const run = await running;
    expect(JSON.parse(run.summary!)).toEqual({ answers: { "Which color?": "Green" } });
    await kiln.runs.releaseSession(wi.id);
  });

  it("asks one question at a time", async () => {
    const { kiln, sha } = kilnWith(async (ctx) => {
      const q = (question: string) => ({ question, options: [{ label: "Yes" }, { label: "No" }] });
      return { summary: JSON.stringify(await ctx.opts.onQuestion!({ questions: [q("A?"), q("B?")] }, new AbortController().signal)) };
    });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Two",
      body: "",
      source: { provider: "linear", issueId: "i1", sessionId: "as1" },
      requester: "a@acme.test",
    });
    const run = await kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt: "go", push: false, workItem: wi, ask: true });
    expect(JSON.parse(run.summary!)).toEqual({ denied: "Ask one question at a time." });
  });
});
