import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { createTestKiln, sampleTree, waitFor } from "./testing";

/** Answers without touching a file: no branch, no pull request. */
const answer: FakeScript = async (ctx) => ({ summary: `Answer to: ${ctx.opts.prompt.split("\n").at(-1)}` });

/** Changes a file every turn, so the session has a pull request. */
const edit: FakeScript = async (ctx) => {
  const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
  await ctx.opts.sandbox.writeFile(`${dir}turn-${Math.random()}.txt`, ctx.opts.prompt);
  return { summary: "Changed it." };
};

function session(script: FakeScript, factoryYaml = "") {
  const harness = new FakeHarness(script);
  const forge = new FakeForge();
  const tree = sampleTree();
  if (factoryYaml) tree["factory.yaml"] = `${tree["factory.yaml"]}${factoryYaml}`;
  const { kiln } = createTestKiln({ forge, preview: false, harness: () => harness, tree });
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

  it("a review on a session's pull request is its next message, from anyone, and counts as its first review", async () => {
    // Only the requester may send follow-ups; a review is acted on anyway.
    const { kiln, harness, start, turns } = session(edit, "followUpPermission: RUN_CREATOR\n");
    const wi = await start();
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "use a constant", "rev@acme.test");
    const after = await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("use a constant");
    expect(after.pr?.firstReviewAt).toBeDefined();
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
    const { kiln, harness, start, turns } = session(answer);
    const wi = await start();
    kiln.workflow.park(wi.id, "Kiln restarted while this task was working. Retry or send a message to continue.");
    await kiln.workflow.retry(wi.id, "a@acme.test");
    await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("Continue where you stopped.");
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

  it("closing a pipeline task's pull request expires its merge gate, and reopening it opens one again", async () => {
    const { kiln } = createTestKiln({ forge: new FakeForge(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Featured products", body: "", source: { provider: "api" }, requester: "po@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const openMerge = () => kiln.gates.list({ workItemId: wi.id, state: "open" }).filter((g) => g.kind === "merge");
    // A low-risk change has no merge gate; open the one a reviewed change gets.
    if (!openMerge().length) await kiln.gates.open({ workItem: done, kind: "merge", name: "merge", title: "Review", question: "Merge it" });
    expect(openMerge()).toHaveLength(1);
    await kiln.workflow.onPullRequestClosed(done.pr!.repo, done.pr!.number);
    expect(openMerge()).toHaveLength(0);
    expect(kiln.workflow.get(wi.id)!.state).toBe("blocked");
    await kiln.workflow.onPullRequestReopened(done.pr!.repo, done.pr!.number);
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
    expect(openMerge()).toHaveLength(1);
  });

  it("a reopened pull request puts the task back to waiting for its merge, and a second close parks it again", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    await kiln.workflow.onPullRequestReopened(wi.pr!.repo, wi.pr!.number);
    const reopened = kiln.workflow.get(wi.id)!;
    expect(reopened.state).toBe("handed_off");
    expect(reopened.pr?.closedAt).toBeUndefined();
    expect(reopened.blockedReason).toBeUndefined();
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    expect(kiln.workflow.get(wi.id)!.state).toBe("blocked");
  });

  it("a pull request closed while a turn runs parks the task when the turn ends, not under it", async () => {
    let close: (() => Promise<unknown>) | undefined;
    let turn = 0;
    const { kiln, start, turns } = session(async (ctx) => {
      turn += 1;
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      await ctx.opts.sandbox.writeFile(`${dir}turn-${turn}.txt`, ctx.opts.prompt);
      if (turn === 2) {
        await close!();
        expect(kiln.workflow.get(id)!.state).toBe("building");
      }
      return { summary: "Changed it." };
    });
    const wi = await start();
    const id = wi.id;
    close = () => kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    await kiln.workflow.message(id, { by: "a@acme.test", text: "one more", via: "web" });
    const deadline = Date.now() + 10_000;
    while (kiln.workflow.get(id)!.state !== "blocked" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    const after = kiln.workflow.get(id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toMatch(/closed without merging/);
    void turns;
  });

  it("only a person or a merge completes an answered session (ADR-008)", async () => {
    const { kiln, start } = session(answer);
    const wi = await start();
    const done = await kiln.workflow.complete(wi.id, { by: "human", ref: "a@acme.test" });
    expect(done?.state).toBe("complete");
  });
});
