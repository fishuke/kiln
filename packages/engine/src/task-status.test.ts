import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { createTestKiln, waitFor } from "./testing";

/** Answers without touching a file: no branch, no pull request. */
const answer: FakeScript = async (ctx) => ({ summary: `Answer to: ${ctx.opts.prompt.split("\n").at(-1)}` });

/** Changes a file every turn, so the session has a pull request. */
const edit: FakeScript = async (ctx) => {
  const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
  await ctx.opts.sandbox.writeFile(`${dir}turn-${Math.random()}.txt`, ctx.opts.prompt);
  return { summary: "Changed it." };
};

function session(script: FakeScript) {
  const harness = new FakeHarness(script);
  const forge = new FakeForge();
  const { kiln } = createTestKiln({ forge, preview: false, harness: () => harness });
  const start = async () => {
    const wi = await kiln.workflow.create({ factory: "webapp", title: "How does login work?", body: "", source: { provider: "kiln" }, requester: "a@acme.test", session: true });
    void kiln.workflow.advance(wi.id);
    return waitFor(kiln, wi.id, ["handed_off", "blocked"]);
  };
  /** Waits until `n` turns ran and the task waits again. */
  const turns = async (id: string, n: number) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const wi = kiln.workflow.get(id)!;
      if (harness.started.length >= n && wi.state === "handed_off") return wi;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`expected ${n} turns; ran ${harness.started.length}, task is ${kiln.workflow.get(id)!.state}`);
  };
  return { kiln, harness, forge, start, turns };
}

describe("task statuses: no dead ends (#56)", () => {
  it("a question answered without changes waits for the person, with no pull request and no merge gate", async () => {
    const { kiln, start } = session(answer);
    const wi = await start();
    expect(wi.state).toBe("handed_off");
    expect(wi.pr).toBeUndefined();
    expect(kiln.gates.list({ workItemId: wi.id }).filter((g) => g.kind === "merge")).toEqual([]);
  });

  it("a follow-up from the web on an answered session starts its next turn", async () => {
    const { kiln, harness, start, turns } = session(answer);
    const wi = await start();
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "and the logout?", via: "web" });
    await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("and the logout?");
  });

  it("a follow-up from the web on a session with a pull request continues the session, not a build stage", async () => {
    const { kiln, harness, start, turns } = session(edit);
    const wi = await start();
    expect(wi.pr).toBeDefined();
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "rename the button too", via: "web" });
    const after = await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("rename the button too");
    expect(after.state).toBe("handed_off");
  });

  it("a review from Kiln's review page on a session's pull request is the session's next message", async () => {
    const { kiln, harness, start, turns } = session(edit);
    const wi = await start();
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "use a constant", "rev@acme.test");
    await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("use a constant");
  });

  it("a parked session continues on a message", async () => {
    const { kiln, harness, start, turns } = session(answer);
    const wi = await start();
    kiln.workflow.park(wi.id, "Kiln restarted while this task was working. Retry or send a message to continue.");
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "go on", via: "web" });
    const after = await turns(wi.id, 2);
    expect(after.blockedReason).toBeUndefined();
    expect(harness.started[1]!.prompt).toContain("go on");
  });

  it("a parked session continues on Retry instead of sitting in building", async () => {
    const { kiln, start, turns } = session(answer);
    const wi = await start();
    kiln.workflow.park(wi.id, "Kiln restarted while this task was working. Retry or send a message to continue.");
    await kiln.workflow.retry(wi.id, "a@acme.test");
    await turns(wi.id, 2);
  });

  it("a task whose only pull request closed without merging needs a person instead of waiting for a merge", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toMatch(/closed without merging/);
    expect(after.pr?.closedAt).toBeDefined();
  });

  it("only a person or a merge completes an answered session (ADR-008)", async () => {
    const { kiln, start } = session(answer);
    const wi = await start();
    const done = await kiln.workflow.complete(wi.id, { by: "human", ref: "a@acme.test" });
    expect(done?.state).toBe("complete");
  });
});
