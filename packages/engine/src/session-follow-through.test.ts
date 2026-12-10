import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge, FakeLinearAgentApi } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { CI_SETTLE_MS, FOLLOW_THROUGH_ATTEMPTS, POST_MERGE_GRACE_MS, POST_MERGE_WATCH_MS } from "./session-follow-through";
import { createTestKiln, sampleTree, waitFor } from "./testing";
import { FakeClock } from "./types";

const SESSION = "---\nagent: implement\nsession: true\ntriggers:\n  - provider: linear\n    event: agent_session_created\n---\n";
const repo = { owner: "acme", name: "web" };

/** Every turn changes a file, so each turn pushes a new head commit. */
const edit: FakeScript = async (ctx) => {
  const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
  await ctx.opts.sandbox.writeFile(`${dir}turn.txt`, ctx.opts.prompt);
  if (!ctx.opts.resume) ctx.emit({ type: "session", id: "claude-1" });
  return { summary: "Done." };
};

async function session() {
  const harness = new FakeHarness(edit);
  const linear = new FakeLinearAgentApi();
  const forge = new FakeForge();
  const clock = new FakeClock();
  const { kiln } = createTestKiln({ clock, forge, preview: false, harness: () => harness, adapters: { linearAgent: linear }, tree: sampleTree({ "automations/linear/automation.md": SESSION }) });
  const { started } = await kiln.automations.handle({
    provider: "linear",
    event: "agent_session_created",
    data: { issueId: "i1", title: "Fix login", body: "fix the login", text: "fix the login", sessionId: "as1" },
    deliveryId: "c1",
  });
  const wi = await waitFor(kiln, started[0]!.id, ["handed_off"]);
  const head = async () => (await forge.getPullRequest(repo, wi.pr!.number))!.headSha!;
  /** Wait for the turn `n` (1-based) to finish. */
  const turn = async (n: number) => {
    for (let i = 0; harness.started.length < n && i < 400; i++) await new Promise((r) => setTimeout(r, 25));
    expect(harness.started).toHaveLength(n);
    await waitFor(kiln, wi.id, ["handed_off"]);
  };
  return { kiln, clock, harness, forge, wi, head, turn };
}

const failing = { status: "failure" as const, runs: [{ name: "lint", conclusion: "success" }, { name: "continuous-integration/jenkins/pr-merge", conclusion: "failure" }] };

describe("session follow-through: CI", () => {
  it("wakes the same session with the failing checks, once per head commit", async () => {
    const { kiln, harness, forge, wi, head, turn } = await session();
    expect(await kiln.followThrough.check(wi)).toEqual([]);
    forge.setChecks(repo, await head(), failing);
    expect(await kiln.followThrough.check(wi)).toEqual([{ pr: "acme/web#1", outcome: "ci_failed" }]);
    await turn(2);
    const prompt = harness.started[1]!.prompt;
    expect(prompt).toContain("<ci_failure_notification>");
    expect(prompt).toContain('<check name="continuous-integration/jenkins/pr-merge">failure</check>');
    expect(prompt).not.toContain('name="lint"');
    expect(harness.started[1]!.resume).toBe("claude-1");
    expect(kiln.workflow.get(wi.id)!.conversation.some((c) => c.from === "kiln" && c.text.startsWith("CI failed on acme/web#1"))).toBe(true);
    // The agent pushed a fix; the old commit's failure is not sent again.
    forge.setChecks(repo, await head(), { status: "success", runs: [{ name: "ci", conclusion: "success" }] });
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([]);
  });

  it("waits for running checks, unless they take too long", async () => {
    const { kiln, clock, forge, wi, head } = await session();
    forge.setChecks(repo, await head(), { status: "failure", runs: [{ name: "lint", conclusion: "failure" }, { name: "e2e", conclusion: "in_progress" }] });
    expect(await kiln.followThrough.check(wi)).toEqual([{ pr: "acme/web#1", outcome: "waiting" }]);
    clock.advance(CI_SETTLE_MS);
    expect(await kiln.followThrough.check(wi)).toEqual([{ pr: "acme/web#1", outcome: "ci_failed" }]);
  });

  it(`stops after ${FOLLOW_THROUGH_ATTEMPTS} attempts and tells the person once`, async () => {
    const { kiln, forge, wi, head, turn } = await session();
    for (let n = 1; n <= FOLLOW_THROUGH_ATTEMPTS; n++) {
      forge.setChecks(repo, await head(), failing);
      expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([{ pr: "acme/web#1", outcome: "ci_failed" }]);
      await turn(n + 1);
    }
    forge.setChecks(repo, await head(), failing);
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([{ pr: "acme/web#1", outcome: "attempts_exhausted" }]);
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([]);
  });

  it("does not count a cancelled check as a failure", async () => {
    const { kiln, forge, wi, head } = await session();
    forge.setChecks(repo, await head(), { status: "failure", runs: [{ name: "ci", conclusion: "cancelled" }] });
    expect(await kiln.followThrough.check(wi)).toEqual([]);
  });

  it("does not spend an attempt on a check waiting for a person's approval", async () => {
    const { kiln, forge, wi, head } = await session();
    forge.setChecks(repo, await head(), { status: "pending", runs: [{ name: "deploy", conclusion: "action_required" }] });
    expect(await kiln.followThrough.check(wi)).toEqual([]);
  });

  it("tells the person again when telling them the attempts ran out failed", async () => {
    const { kiln, forge, wi, head, turn } = await session();
    for (let n = 1; n <= FOLLOW_THROUGH_ATTEMPTS; n++) {
      forge.setChecks(repo, await head(), failing);
      await kiln.followThrough.check(kiln.workflow.get(wi.id)!);
      await turn(n + 1);
    }
    forge.setChecks(repo, await head(), failing);
    const notify = kiln.notify.bind(kiln);
    kiln.notify = async () => {
      throw new Error("chat is down");
    };
    await expect(kiln.followThrough.check(kiln.workflow.get(wi.id)!)).rejects.toThrow("chat is down");
    kiln.notify = notify;
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([{ pr: "acme/web#1", outcome: "attempts_exhausted" }]);
  });

  it("leaves a merged pull request alone", async () => {
    const { kiln, forge, wi, head } = await session();
    forge.setChecks(repo, await head(), failing);
    await forge.merge(repo, wi.pr!.number, "alice");
    expect(await kiln.followThrough.check(wi)).toEqual([]);
  });
});

describe("session follow-through: merge conflicts and stale branches", () => {
  it("wakes the session to merge the base in when the pull request conflicts, once per head and base", async () => {
    const { kiln, harness, forge, wi, turn } = await session();
    forge.setChecks(repo, (await forge.getPullRequest(repo, wi.pr!.number))!.headSha!, failing);
    forge.setMergeable(repo, wi.pr!.number, false, "dirty");
    // Conflicts first; the CI failure waits for the next check.
    expect(await kiln.followThrough.check(wi)).toEqual([{ pr: "acme/web#1", outcome: "conflict" }]);
    await turn(2);
    const prompt = harness.started[1]!.prompt;
    expect(prompt).toContain("<merge_conflict_notification>");
    expect(prompt).toContain("<base>main</base>");
    expect(prompt).toContain("Do not rebase or rewrite history");
    expect(kiln.workflow.get(wi.id)!.conversation.some((c) => c.from === "kiln" && c.text === "acme/web#1 has merge conflicts with main. Bringing main in.")).toBe(true);
    forge.setMergeable(repo, wi.pr!.number, true, "clean");
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([]);
  });

  it("brings the base in when the forge won't merge a branch that is behind", async () => {
    const { kiln, harness, forge, wi, turn } = await session();
    forge.setMergeable(repo, wi.pr!.number, true, "behind");
    expect(await kiln.followThrough.check(wi)).toEqual([{ pr: "acme/web#1", outcome: "behind" }]);
    await turn(2);
    expect(harness.started[1]!.prompt).toContain("<branch_freshness_notification>");
    // Unknown mergeability (the forge is still working it out) does nothing.
    forge.setMergeable(repo, wi.pr!.number, null);
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([]);
  });

  it(`gives up on conflicts after ${FOLLOW_THROUGH_ATTEMPTS} attempts`, async () => {
    const { kiln, forge, wi, turn } = await session();
    for (let n = 1; n <= FOLLOW_THROUGH_ATTEMPTS; n++) {
      forge.setMergeable(repo, wi.pr!.number, false, "dirty");
      expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([{ pr: "acme/web#1", outcome: "conflict" }]);
      await turn(n + 1);
    }
    forge.setMergeable(repo, wi.pr!.number, false, "dirty");
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([{ pr: "acme/web#1", outcome: "attempts_exhausted" }]);
  });
});

describe("session follow-through: after the merge", () => {
  it("starts a session to fix the base branch when the merge commit's checks fail", async () => {
    const { kiln, forge, wi } = await session();
    const merged = await forge.merge(repo, wi.pr!.number, "alice");
    const done = (await kiln.workflow.onPullRequestMerged("acme/web", wi.pr!.number, "alice"))!;
    expect(done.state).toBe("complete");
    forge.setChecks(repo, merged.mergeSha!, { status: "pending", runs: [{ name: "deploy", conclusion: "in_progress" }] });
    expect(await kiln.followThrough.check(done)).toEqual([]);
    forge.setChecks(repo, merged.mergeSha!, failing);
    expect(await kiln.followThrough.check(done)).toEqual([{ pr: "acme/web#1", outcome: "post_merge_failed" }]);
    const fix = kiln.workflow.list().find((w) => w.id !== wi.id)!;
    expect(fix.title).toBe("Fix main after acme/web#1");
    expect(fix.body).toContain("continuous-integration/jenkins/pr-merge");
    expect(fix.repos).toEqual([{ repo: "acme/web", role: "changed" }]);
    expect(kiln.workflow.isSession(fix)).toBe(true);
    expect(kiln.workflow.get(wi.id)!.conversation.at(-1)!.text).toContain("I started fixing it");
    expect(await kiln.followThrough.check(done)).toEqual([]);
  });

  it("keeps watching while the merge commit has no checks yet, and ends the watch when they pass", async () => {
    const { kiln, clock, forge, wi } = await session();
    const merged = await forge.merge(repo, wi.pr!.number, "alice");
    const done = (await kiln.workflow.onPullRequestMerged("acme/web", wi.pr!.number, "alice"))!;
    forge.setChecks(repo, merged.mergeSha!, { status: "success", runs: [] });
    expect(await kiln.followThrough.check(done)).toEqual([]);
    forge.setChecks(repo, merged.mergeSha!, { status: "success", runs: [{ name: "ci", conclusion: "success" }] });
    // A slower CI may not have posted yet: a pass counts only after the grace time.
    expect(await kiln.followThrough.check(done)).toEqual([]);
    clock.advance(POST_MERGE_GRACE_MS);
    expect(await kiln.followThrough.check(done)).toEqual([{ pr: "acme/web#1", outcome: "post_merge_passed" }]);
    expect(await kiln.followThrough.check(done)).toEqual([]);
    expect(kiln.workflow.list()).toHaveLength(1);
  });

  it("stops watching a merged pull request when the watch, counted from its merge, ends", async () => {
    const { kiln, clock, forge, wi } = await session();
    const merged = await forge.merge(repo, wi.pr!.number, "alice");
    const done = (await kiln.workflow.onPullRequestMerged("acme/web", wi.pr!.number, "alice"))!;
    clock.advance(POST_MERGE_WATCH_MS);
    forge.setChecks(repo, merged.mergeSha!, failing);
    expect(await kiln.followThrough.check(done)).toEqual([]);
  });
});

describe("session follow-through: robustness", () => {
  it("does not send a notice twice when telling the person fails after the agent was woken", async () => {
    const { kiln, forge, wi, head, turn } = await session();
    forge.setChecks(repo, await head(), failing);
    const notify = kiln.notify.bind(kiln);
    let fail = true;
    kiln.notify = async (...args: Parameters<typeof notify>) => {
      if (fail) {
        fail = false;
        throw new Error("chat is down");
      }
      return notify(...args);
    };
    await expect(kiln.followThrough.check(wi)).rejects.toThrow("chat is down");
    await turn(2);
    forge.setChecks(repo, await head(), { status: "success", runs: [{ name: "ci", conclusion: "success" }] });
    // The old commit's failure was recorded before the error: no second notice, no second attempt.
    expect(await kiln.followThrough.check(kiln.workflow.get(wi.id)!)).toEqual([]);
  });

  it("reports a merge commit's failure when another check never finishes", async () => {
    const { kiln, clock, forge, wi } = await session();
    const merged = await forge.merge(repo, wi.pr!.number, "alice");
    const done = (await kiln.workflow.onPullRequestMerged("acme/web", wi.pr!.number, "alice"))!;
    forge.setChecks(repo, merged.mergeSha!, { status: "failure", runs: [{ name: "build", conclusion: "failure" }, { name: "deploy", conclusion: "in_progress" }] });
    expect(await kiln.followThrough.check(done)).toEqual([]);
    clock.advance(CI_SETTLE_MS);
    expect(await kiln.followThrough.check(done)).toEqual([{ pr: "acme/web#1", outcome: "post_merge_failed" }]);
  });

  it("tries again when starting the post-merge fix fails", async () => {
    const { kiln, forge, wi } = await session();
    const merged = await forge.merge(repo, wi.pr!.number, "alice");
    const done = (await kiln.workflow.onPullRequestMerged("acme/web", wi.pr!.number, "alice"))!;
    forge.setChecks(repo, merged.mergeSha!, failing);
    const create = kiln.workflow.create.bind(kiln.workflow);
    kiln.workflow.create = async () => {
      throw new Error("store is busy");
    };
    await expect(kiln.followThrough.check(done)).rejects.toThrow("store is busy");
    kiln.workflow.create = create;
    expect(await kiln.followThrough.check(done)).toEqual([{ pr: "acme/web#1", outcome: "post_merge_failed" }]);
  });

  it("audits a lasting forge error once, not every minute", async () => {
    const { kiln, clock, forge } = await session();
    forge.getPullRequest = async () => {
      throw new Error("GitHub returned 502");
    };
    for (let i = 0; i < 3; i++) {
      await kiln.followThrough.tick();
      clock.advance(60_000);
    }
    expect(kiln.auditLog().filter((a) => a.action === "session.follow_through_failed")).toHaveLength(1);
  });

  it("ignores, and audits, a repository the factory does not have", async () => {
    const { kiln } = await session();
    const wi = await kiln.workflow.create({ factory: kiln.workflow.list()[0]!.factory, title: "x", body: "y", source: { provider: "api" }, requester: "a@acme.test", session: true, repo: "evil/other", dedupe: false });
    expect(wi.repos).toBeUndefined();
    expect(kiln.auditLog().find((a) => a.action === "work_item.repo_ignored")).toMatchObject({ target: wi.id, details: { repo: "evil/other" } });
  });
});
