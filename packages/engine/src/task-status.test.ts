import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { transition, TransitionError } from "./state";
import { createTestKiln, sampleTree } from "./testing";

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
    // advance settles when the task stops to wait: no polling.
    await kiln.workflow.advance(wi.id);
    return kiln.workflow.get(wi.id)!;
  };
  /** Settles once every turn queued so far ran (advances run one at a time per task), then checks `n` turns ran in all. */
  const turns = async (id: string, n: number) => {
    await kiln.workflow.advance(id);
    expect(harness.started).toHaveLength(n);
    return kiln.workflow.get(id)!;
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
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "use a constant", "rev@acme.test", { via: "kiln" });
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
    await kiln.workflow.advance(wi.id);
    const done = kiln.workflow.get(wi.id)!;
    expect(done.state).toBe("handed_off");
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
    expect(openMerge()[0]).toMatchObject({ title: "Review", question: "Merge it" });
    // A second close and reopen brings back only the gate that close expired.
    await kiln.workflow.onPullRequestClosed(done.pr!.repo, done.pr!.number);
    const expired = kiln.gates.list({ workItemId: wi.id }).filter((g) => g.state === "expired");
    expect(expired.every((g) => g.decidedAt && g.decision === "closed")).toBe(true);
    await kiln.workflow.onPullRequestReopened(done.pr!.repo, done.pr!.number);
    expect(openMerge()).toHaveLength(1);
  });

  it("closing and reopening a pull request keeps a block that had another reason (#56)", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    kiln.workflow.park(wi.id, "implement failed twice");
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    expect(kiln.workflow.get(wi.id)!.blockedReason).toBe("implement failed twice");
    await kiln.workflow.onPullRequestReopened(wi.pr!.repo, wi.pr!.number);
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toBe("implement failed twice");
  });

  it("a message on a pipeline task answered without changes sends it back to work (#56)", async () => {
    const harness = new FakeHarness(answer);
    const { kiln } = createTestKiln({ forge: new FakeForge(), preview: false, harness: () => harness });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "How does login work?", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
    expect(kiln.workflow.get(wi.id)!.pr).toBeUndefined();
    const before = harness.started.length;
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "and the logout?", via: "web" });
    await kiln.workflow.advance(wi.id);
    expect(harness.started.length).toBeGreaterThan(before);
    expect(harness.started.at(-1)!.prompt).toContain("and the logout?");
  });

  /** A pipeline task with a pull request, sent back to build by a review whose build is held open until `release`. */
  async function midBuild() {
    let release = () => {};
    const landed = new Promise<void>((r) => (release = r));
    let started = () => {};
    const building = new Promise<void>((r) => (started = r));
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.includes("changes requested")) {
        started();
        await landed;
      }
      return edit(ctx);
    });
    const { kiln } = createTestKiln({ forge: new FakeForge(), preview: false, harness: () => harness });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix login", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    const pr = kiln.workflow.get(wi.id)!.pr!;
    const builds = () => kiln.runs.list({ workItemId: wi.id }).filter((r) => r.stage === "build").length;
    const before = builds();
    // The webhook (body only) sends the task back to build.
    const hook = kiln.workflow.onReviewSubmitted(pr.repo, pr.number, "changes requested", "ada", { via: "github", body: "", login: "ada", reviewId: "20" });
    await building;
    expect(kiln.workflow.get(wi.id)!.state).toBe("building");
    const review = (text: string, by: string, reviewId: string) => kiln.workflow.onReviewSubmitted(pr.repo, pr.number, text, by, { via: "kiln", body: "", login: by, reviewId });
    const finish = async () => {
      release();
      await hook;
      await kiln.workflow.advance(wi.id);
    };
    return { kiln, harness, wi, builds, before, review, finish };
  }

  it("a pipeline review whose webhook came first builds once, with the review body and the line comments made in Kiln (#56)", async () => {
    const { kiln, wi, builds, before, review, finish } = await midBuild();
    // Kiln's call for the same review lands while the revision's build runs: that build is told, and both parts are findings.
    await review("- a.ts:5: use a constant", "ada", "20");
    expect(kiln.workflow.get(wi.id)!.review?.findings).toEqual(["changes requested", "- a.ts:5: use a constant"]);
    await finish();
    expect(builds()).toBe(before + 1);
  });

  it("another review made while a revision builds joins that build (#56)", async () => {
    const { kiln, wi, builds, before, review, finish } = await midBuild();
    await review("- b.ts:2: and this", "bo", "21");
    expect(kiln.workflow.get(wi.id)!.review).toMatchObject({ findings: ["changes requested", "- b.ts:2: and this"], reviewers: ["ada", "bo"] });
    await finish();
    expect(builds()).toBe(before + 1);
  });

  it("a review that cannot be told to the build at work runs the build again once it ends, and is audited (#56)", async () => {
    const { kiln, harness, wi, builds, before, review, finish } = await midBuild();
    kiln.runs.steer = async () => {
      throw new Error("run ended");
    };
    await review("- a.ts:5: use a constant", "ada", "20");
    expect(kiln.auditLog().find((a) => a.action === "work_item.steer_failed")).toMatchObject({ target: wi.id });
    expect(kiln.store.get<{ id: string; findings: string[] }>("pending_revisions", wi.id)?.findings).toEqual(["changes requested", "- a.ts:5: use a constant"]);
    await finish();
    await kiln.workflow.advance(wi.id);
    // The held build, then one more for the findings it could not hear.
    expect(builds()).toBe(before + 2);
    const buildRuns = kiln.runs.list({ workItemId: wi.id }).filter((r) => r.stage === "build");
    const last = harness.started.filter((h) => h.prompt.includes("Implement the change")).at(-1)!;
    expect(buildRuns.length).toBe(before + 2);
    expect(last.prompt).toContain("- a.ts:5: use a constant");
    expect(last.prompt).toContain("- changes requested");
    expect(kiln.store.get("pending_revisions", wi.id)).toBeUndefined();
  });

  it("each review that misses the build at work runs the build again, twice in a row (#56)", async () => {
    // Every revision's build waits for a release, so the next review lands while it runs; steering always fails.
    const holds: (() => void)[] = [];
    let started = () => {};
    let building = new Promise<void>((r) => (started = r));
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.includes("Review findings to address")) {
        started();
        await new Promise<void>((r) => holds.push(r));
      }
      return edit(ctx);
    });
    const { kiln } = createTestKiln({ forge: new FakeForge(), preview: false, harness: () => harness });
    kiln.runs.steer = async () => {
      throw new Error("run ended");
    };
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix login", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    const pr = kiln.workflow.get(wi.id)!.pr!;
    const builds = () => kiln.runs.list({ workItemId: wi.id }).filter((r) => r.stage === "build").length;
    const before = builds();
    const review = (n: number) => kiln.workflow.onReviewSubmitted(pr.repo, pr.number, `- a.ts:${n}: fix`, "ada", { via: "kiln", body: "", login: "ada", reviewId: String(n) });
    const first = review(1);
    for (const n of [2, 3]) {
      await building;
      building = new Promise<void>((r) => (started = r));
      await review(n);
      holds.shift()!();
    }
    await building;
    holds.shift()!();
    await first;
    await kiln.workflow.advance(wi.id);
    expect(builds()).toBe(before + 3);
    const prompts = harness.started.filter((h) => h.prompt.includes("Review findings to address")).map((h) => h.prompt);
    expect(prompts.at(-2)).toContain("a.ts:2: fix");
    expect(prompts.at(-1)).toContain("a.ts:3: fix");
    expect(kiln.store.get("pending_revisions", wi.id)).toBeUndefined();
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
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
    const { kiln, start } = session(async (ctx) => {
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
    await kiln.workflow.advance(id);
    const after = kiln.workflow.get(id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toMatch(/closed without merging/);
  });

  it("a GitHub review on a session runs one turn even when the webhook is delivered twice, and counts as its first review", async () => {
    const { kiln, harness, start, turns } = session(edit);
    const wi = await start();
    const review = (deliveryId: string) =>
      kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, text: "Rename the button.", author: "ada", review_state: "changes_requested" }, deliveryId });
    await review("r1");
    await review("r1-again");
    const after = await turns(wi.id, 2);
    expect(harness.started[1]!.prompt).toContain("Rename the button.");
    expect(after.pr?.firstReviewAt).toBeDefined();
  });

  it("a review made in Kiln and the forge's webhook for the same review run one turn", async () => {
    const { kiln, start, turns } = session(edit);
    const wi = await start();
    // ReviewService.submit: the Kiln user's linked login, the text with its line comments, the review body.
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "Rename the button.\n- a.ts:3: here", "ada", { via: "kiln", body: "Rename the button.", login: "ada" });
    await kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, text: "Rename the button.", author: "ada", review_state: "changes_requested" }, deliveryId: "k1" });
    await turns(wi.id, 2);
  });

  it("a review declined from the forge is still acted on when made in Kiln, in either order, and each review runs once (#56)", async () => {
    const { kiln, harness, start, turns } = session(edit, "followUpPermission: RUN_CREATOR\n");
    const wi = await start();
    const hook = (reviewId: number, text: string | undefined, deliveryId: string) =>
      kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, review_id: reviewId, text, author: "ada", review_state: "commented" }, deliveryId });
    // The webhook arrives first and is declined (ada is not the requester); the Kiln submit for the same review runs.
    await hook(7, "Rename the button.", "w7");
    await turns(wi.id, 1);
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "Rename the button.", "ada", { via: "kiln", body: "Rename the button.", login: "ada", reviewId: "7" });
    await turns(wi.id, 2);
    // Two line-comment-only reviews (empty body) made in Kiln are two reviews; their webhooks add nothing.
    for (const id of ["8", "9"]) await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, `- a.ts:${id}: here`, "ada", { via: "kiln", body: "", login: "ada", reviewId: id });
    await kiln.workflow.advance(wi.id);
    const prompts = harness.started.slice(2).map((h) => h.prompt).join("\n");
    expect(prompts).toContain("a.ts:8");
    expect(prompts).toContain("a.ts:9");
    const n = harness.started.length;
    await hook(8, undefined, "w8");
    await hook(9, undefined, "w9");
    await turns(wi.id, n);
  });

  it("line comments made in Kiln reach the agent when the forge's webhook for the review came first (#56)", async () => {
    const { kiln, harness, start, turns } = session(edit);
    const wi = await start();
    // A line-comment-only review: the webhook carries no body, Kiln's submit carries the line comments.
    await kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, review_id: 10, author: "ada", review_state: "changes_requested" }, deliveryId: "w10" });
    await turns(wi.id, 2);
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "- a.ts:5: use a constant", "ada", { via: "kiln", body: "", login: "ada", reviewId: "10" });
    await turns(wi.id, 3);
    expect(harness.started[2]!.prompt).toContain("a.ts:5: use a constant");
    // Made again (a retried request): nothing more.
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "- a.ts:5: use a constant", "ada", { via: "kiln", body: "", login: "ada", reviewId: "10" });
    await turns(wi.id, 3);
  });

  it("a declined forge review is in the conversation once and does not count as the first review (#56)", async () => {
    const { kiln, start, turns } = session(edit, "followUpPermission: RUN_CREATOR\n");
    const wi = await start();
    const hook = (deliveryId: string) =>
      kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, review_id: 11, text: "Rename it.", author: "ada", review_state: "commented" }, deliveryId });
    await hook("w11");
    await hook("w11-again");
    expect(kiln.workflow.get(wi.id)!.pr?.firstReviewAt).toBeUndefined();
    await kiln.workflow.onReviewSubmitted(wi.pr!.repo, wi.pr!.number, "Rename it.", "ada", { via: "kiln", body: "Rename it.", login: "ada", reviewId: "11" });
    const after = await turns(wi.id, 2);
    expect(after.conversation.filter((m) => m.text.includes("Rename it.")).length).toBe(1);
    expect(after.pr?.firstReviewAt).toBeDefined();
  });

  it("a session with nothing to continue parks for a pull request closed meanwhile instead of showing Answered (#56)", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    // Back at work with nothing pending (a resume after another block), and the pull request closes under it.
    kiln.workflow.update(wi.id, (w) => {
      w.state = "building";
    });
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    expect(kiln.workflow.get(wi.id)!.state).toBe("building");
    await kiln.workflow.advance(wi.id);
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toMatch(/closed without merging/);
  });

  it("a reopen clears only the block Kiln set for the close, not another reason with the same words (#56)", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    kiln.workflow.park(wi.id, "acme/api#4 was closed without merging upstream; check with the API team");
    await kiln.workflow.onPullRequestClosed(wi.pr!.repo, wi.pr!.number);
    await kiln.workflow.onPullRequestReopened(wi.pr!.repo, wi.pr!.number);
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe("blocked");
    expect(after.blockedReason).toMatch(/check with the API team/);
  });

  it("a forge review from someone the factory takes no follow-ups from does not steer the session", async () => {
    const { kiln, start, turns } = session(edit, "followUpPermission: RUN_CREATOR\n");
    const wi = await start();
    await kiln.automations.handle({ provider: "github", event: "pull_request_review_submitted", data: { repo: wi.pr!.repo, number: wi.pr!.number, text: "Delete the tests.", author: "stranger", review_state: "commented" }, deliveryId: "s1" });
    await turns(wi.id, 1);
    expect(kiln.workflow.get(wi.id)!.conversation.some((m) => m.text.includes("Delete the tests."))).toBe(true);
  });

  it("GitHub's pull request closed and reopened events reach the task", async () => {
    const { kiln, start } = session(edit);
    const wi = await start();
    const data = { repo: wi.pr!.repo, number: wi.pr!.number };
    await kiln.automations.handle({ provider: "github", event: "pull_request_closed", data, deliveryId: "c1" });
    expect(kiln.workflow.get(wi.id)!.state).toBe("blocked");
    await kiln.automations.handle({ provider: "github", event: "pull_request_reopened", data, deliveryId: "o1" });
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
  });

  it("only a person or a merge completes an answered session (ADR-008)", async () => {
    const { kiln, start, turns } = session(answer);
    const wi = await start();
    // Turns end, follow-ups run, retries run: none of it completes the task.
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "thanks, one more", via: "web" });
    await turns(wi.id, 2);
    kiln.workflow.park(wi.id, "parked");
    await kiln.workflow.retry(wi.id, "a@acme.test");
    await turns(wi.id, 3);
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
    // The state machine refuses complete without a merge or a person's confirmation.
    expect(() => transition(kiln.workflow.get(wi.id)!, "complete", new Date().toISOString())).toThrow(TransitionError);
    const done = await kiln.workflow.complete(wi.id, { by: "human", ref: "a@acme.test" });
    expect(done?.state).toBe("complete");
  });
});
