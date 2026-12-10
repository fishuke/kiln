import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge, FakeLinearAgentApi, type IncomingEvent } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { createTestKiln, sampleTree, waitFor } from "./testing";
import { FakeClock } from "./types";

const ev = (
  event: string,
  data: IncomingEvent["data"],
  deliveryId: string,
): IncomingEvent => ({ provider: "linear", event, data, deliveryId });
const SESSION =
  "---\nagent: implement\nsession: true\ntriggers:\n  - provider: linear\n    event: agent_session_created\n---\n";

function sessionKiln(script: FakeScript, opts: { clock?: FakeClock; sessionPrRetryDelaysMs?: number[] } = {}) {
  const harness = new FakeHarness(script);
  const linear = new FakeLinearAgentApi();
  const forge = new FakeForge();
  const { kiln } = createTestKiln({
    forge,
    preview: false,
    harness: () => harness,
    adapters: { linearAgent: linear },
    tree: sampleTree({ "automations/linear/automation.md": SESSION }),
    ...opts,
  });
  const start = async (text = "fix the login") => {
    const { started } = await kiln.automations.handle(
      ev(
        "agent_session_created",
        {
          issueId: "i1",
          title: "Fix login",
          body: text,
          text,
          sessionId: "as1",
        },
        `c-${Math.random()}`,
      ),
    );
    return started[0]!;
  };
  const say = (text: string) =>
    kiln.automations.handle(
      ev(
        "agent_session_prompted",
        { issueId: "i1", sessionId: "as1", text, author: "a@acme.test" },
        `p-${Math.random()}`,
      ),
    );
  return { kiln, harness, linear, forge, start, say };
}

/** Wait until `cond` holds (the tick opens pull requests in the background). */
async function until(cond: () => boolean, ms = 3000) {
  for (const end = Date.now() + ms; !cond() && Date.now() < end; ) await new Promise((r) => setTimeout(r, 10));
}
const settle = () => new Promise((r) => setTimeout(r, 100));

/** A turn that changes a file, so Kiln has a branch to push. */
const edit: FakeScript = async (ctx) => {
  const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
  await ctx.opts.sandbox.writeFile(
    `${dir}turn-${ctx.opts.resume ?? "first"}.txt`,
    ctx.opts.prompt,
  );
  if (!ctx.opts.resume) ctx.emit({ type: "session", id: "claude-1" });
  return {
    summary: ctx.opts.resume
      ? `Resumed and did: ${ctx.opts.prompt}`
      : "Fixed the login.",
  };
};

describe("session work items (ADR-021)", () => {
  it("works on the request at once and answers in the session with a draft pull request", async () => {
    const { kiln, harness, linear, start } = sessionKiln(edit);
    const wi = await start();
    const done = await waitFor(kiln, wi.id, ["handed_off", "blocked"]);
    expect(done.state).toBe("handed_off");
    // One agent, no triage, spec or review runs.
    expect(
      kiln.runs.list({ workItemId: wi.id }).map((r) => [r.agent, r.stage]),
    ).toEqual([["implement", "session"]]);
    expect(harness.started[0]!.prompt).toContain("fix the login");
    expect(harness.started[0]!.onQuestion).toBeTypeOf("function");
    expect(done.pr).toBeDefined();
    const response = linear.activities
      .filter((a) => a.activity.type === "response")
      .at(-1)!.activity.body;
    expect(response).toContain("Fixed the login.");
    expect(response).toContain(done.pr!.url);
    expect(kiln.gates.list({ workItemId: wi.id, state: "open" })).toEqual([]);
  });

  it("gives the session's agent Atlas's workflow skills next to the factory's own", async () => {
    const { kiln, harness, start } = sessionKiln(edit);
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const names = (harness.started[0]!.skills ?? []).map((s) => s.name);
    expect(names).toEqual(expect.arrayContaining(["implementation", "debug", "investigate", "verify-and-ship"]));
    expect(new Set(names).size).toBe(names.length);
    expect(harness.started[0]!.skills!.find((s) => s.name === "verify-and-ship")!.body).toContain("Kiln pushes the branch");
  });

  it("starts the next turn from a reply, in the same sandbox, resuming Claude's session", async () => {
    const { kiln, harness, start, say } = sessionKiln(edit);
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    await say("and the footer");
    await waitFor(kiln, wi.id, ["building"], 2000).catch(() => undefined);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.resume).toBe("claude-1");
    expect(harness.started[1]!.prompt).toContain("and the footer");
    expect(harness.started[1]!.prompt).not.toContain("fix the login");
    expect(harness.started[1]!.sandbox.id).toBe(harness.started[0]!.sandbox.id);
  });

  it("feeds a reply into the running turn", async () => {
    const { kiln, harness, start, say } = sessionKiln(async (ctx) => ({
      summary: `heard: ${(await ctx.nextSteer(5000)) ?? "nothing"}`,
    }));
    const wi = await start();
    await waitFor(kiln, wi.id, ["building"]);
    for (
      let i = 0;
      i < 100 &&
      !kiln.runs
        .list({ workItemId: wi.id })
        .some((r) => kiln.runs.isActive(r.id) && r.status === "running");
      i++
    )
      await new Promise((r) => setTimeout(r, 20));
    await say("use the blue button");
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(kiln.runs.list({ workItemId: wi.id })[0]!.summary).toBe(
      "heard: use the blue button",
    );
    expect(harness.started).toHaveLength(1);
  });

  it("stops the running turn on stop", async () => {
    const { kiln, linear, start, say } = sessionKiln(async (ctx) => {
      await ctx.nextSteer(5000);
      return { summary: ctx.signal.cancelled ? "" : "kept going" };
    });
    const wi = await start();
    for (
      let i = 0;
      i < 100 &&
      !kiln.runs
        .list({ workItemId: wi.id })
        .some((r) => r.status === "running");
      i++
    )
      await new Promise((r) => setTimeout(r, 20));
    await say("stop");
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(
      linear.activities.filter((a) => a.activity.type === "response").at(-1)!
        .activity.body,
    ).toMatch(/^Stopped/);
  });

  it("closes the session when the issue is done or canceled in Linear, and destroys its sandbox", async () => {
    const { kiln, start } = sessionKiln(edit);
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    await kiln.automations.handle(
      ev(
        "issue_state_changed",
        { issueId: "i1", issue_ids: ["i1"], state_types: ["canceled"] },
        "s1",
      ),
    );
    expect(kiln.workflow.get(wi.id)!.state).toBe("cancelled");
  });

  it("briefs the agent with the Linear issue, its comments and its uploads", async () => {
    const { kiln, harness, linear, start, say } = sessionKiln(edit);
    const shot = "https://uploads.linear.app/o/i/shot.png";
    linear.issues.i1 = {
      id: "i1",
      identifier: "ENG-7",
      title: "Fix login",
      description: `It breaks.\n\n![shot](${shot})`,
      url: "https://linear.app/acme/issue/ENG-7",
      state: "Todo",
      labels: [],
      assignee: { name: "Ada" },
      comments: [{ id: "c1", author: "Ada", createdAt: "2026-12-01T10:00:00Z", body: "Only on Safari." }],
    };
    linear.uploads[shot] = { bytes: new TextEncoder().encode("png"), contentType: "image/png" };
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const first = harness.started[0]!;
    expect(first.prompt).toContain("<identifier>ENG-7</identifier>");
    expect(first.prompt).toContain("Only on Safari.");
    expect(first.prompt).toMatch(/\.kiln\/attachments\/[^\s]*shot\.png/);
    expect(first.instructions).toContain("<task_management_instructions>");
    // When the sandbox is gone, the next turn gets the issue again with the new message to address.
    await kiln.runs.releaseSession(wi.id);
    await say("and the footer");
    await waitFor(kiln, wi.id, ["building"], 2000).catch(() => undefined);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(harness.started[1]!.prompt).toMatch(/<new_comment_to_address>[\s\S]*and the footer/);
    expect(harness.started[1]!.prompt).toContain("Only on Safari.");
  });

  it("works in the repository the issue's tag names, from the tag's base branch", async () => {
    const { kiln, linear, forge, start } = sessionKiln(edit);
    linear.issues.i1 = { id: "i1", identifier: "ENG-8", title: "Fix login", description: "[repo=web#main] it breaks", url: "", state: "Todo", labels: [], comments: [] };
    const wi = await start();
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.repos).toEqual([{ repo: "acme/web", base: "main", role: "changed" }]);
    expect(kiln.auditLog().find((a) => a.action === "work_item.routed")?.details).toMatchObject({ method: "description-tag" });
    expect(forge.pulls[0]).toMatchObject({ repo: "acme/web", base: "main", draft: true });
  });

  it("shows the agent's work, not Kiln's stages, and continues on a pull request review", async () => {
    const { kiln, harness, linear, forge, start } = sessionKiln(edit);
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const thoughts = linear.activities.filter((a) => a.activity.type === "thought").map((a) => a.activity.body);
    expect(thoughts.some((t) => /^(Building|Reviewing):/.test(t))).toBe(false);
    const pr = forge.pulls[0]!;
    await kiln.automations.handle({
      provider: "github",
      event: "pull_request_review_submitted",
      data: { repo: pr.repo, number: pr.number, text: "Rename the button.", author: "ada", review_state: "changes_requested" },
      deliveryId: "r1",
    });
    await waitFor(kiln, wi.id, ["building"], 2000).catch(() => undefined);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain("Rename the button.");
  });

  it("starts one task per Linear session: a label's session automation wins over the default", async () => {
    const harness = new FakeHarness(edit);
    const { kiln } = createTestKiln({
      preview: false,
      harness: () => harness,
      adapters: { linearAgent: new FakeLinearAgentApi() },
      tree: sampleTree({
        "automations/linear/automation.md": SESSION,
        "agents/debugger/agent.md": "---\nagentType: IMPLEMENT\n---\nFind the root cause first.\n",
        "automations/bugs/automation.md":
          "---\nagent: debugger\nsession: true\ntriggers:\n  - provider: linear\n    event: agent_session_created\n    filter:\n      labels: [Bug]\n---\n",
      }),
    });
    const created = (labels: string[], id: string) =>
      kiln.automations.handle(ev("agent_session_created", { issueId: id, title: "Fix", body: "fix", text: "fix", sessionId: `s-${id}`, labels }, `d-${id}`));
    const bug = await created(["Bug"], "i1");
    const agentOf = (w: unknown) => (w as { plan?: { stages: { agent?: string }[] } }).plan?.stages[0]?.agent;
    expect(bug.started.map(agentOf)).toEqual(["debugger"]);
    expect((await created([], "i2")).started.map(agentOf)).toEqual(["implement"]);
  });

  it("starts cold with the conversation so far when the sandbox is gone", async () => {
    const { kiln, harness, start, say } = sessionKiln(edit);
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    await kiln.runs.releaseSession(wi.id);
    await say("and the footer");
    await waitFor(kiln, wi.id, ["building"], 2000).catch(() => undefined);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(harness.started[1]!.resume).toBeUndefined();
    expect(harness.started[1]!.prompt).toContain("fix the login");
    expect(harness.started[1]!.prompt).toContain("and the footer");
  });
  it("shows the session's pull request on the run that pushed it", async () => {
    const { kiln, start } = sessionKiln(edit);
    const wi = await start();
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const run = kiln.runs.list({ workItemId: wi.id })[0]!;
    expect(kiln.runs.get(run.id)!.artifacts.filter((a) => a.kind === "pr").map((a) => a.url)).toEqual([done.pr!.url]);
  });

  it("opens the pull request when a follow-up on the run page pushes the branch after the turn", async () => {
    let turns = 0;
    const { kiln, start } = sessionKiln(async (ctx) => {
      turns += 1;
      // The first turn only answers; the follow-up changes a file.
      if (turns === 1) return { summary: "Looked around." };
      return edit(ctx);
    });
    const wi = await start();
    const first = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(first.pr).toBeUndefined();
    const run = kiln.runs.list({ workItemId: wi.id })[0]!;
    const { run: next } = await kiln.runs.followup(run.id, { message: "now fix it", by: "a@acme.test" });
    for (let i = 0; i < 200 && !kiln.runs.get(next.id)!.finishedAt; i++) await new Promise((r) => setTimeout(r, 25));
    expect((kiln.runs.get(next.id)!.result?.pushed as unknown[]).length).toBe(1);
    for (let i = 0; i < 200 && !kiln.workflow.get(wi.id)!.pr; i++) await new Promise((r) => setTimeout(r, 25));
    const pr = kiln.workflow.get(wi.id)!.pr;
    expect(pr).toBeDefined();
    expect(kiln.runs.get(next.id)!.artifacts.filter((a) => a.kind === "pr").map((a) => a.url)).toEqual([pr!.url]);
  });

  it("tries again after 1, 5 and 15 minutes when opening the pull request fails, says so twice, and starts over on the next push", async () => {
    const clock = new FakeClock();
    let turns = 0;
    const { kiln, forge, start } = sessionKiln(
      async (ctx) => {
        turns += 1;
        return edit(ctx);
      },
      { clock },
    );
    const open = forge.openPullRequest.bind(forge);
    let fail = true;
    let tries = 0;
    forge.openPullRequest = async (input) => {
      tries += 1;
      if (fail) throw new Error("HTTP 502 from the forge");
      return open(input);
    };
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const said = () => kiln.workflow.get(wi.id)!.conversation.filter((m) => m.text.startsWith("Could not open a pull request")).map((m) => m.text);
    expect(tries).toBe(1);
    expect(said()).toEqual(["Could not open a pull request in acme/web: HTTP 502 from the forge. Kiln tries again in a few minutes."]);
    await kiln.tick();
    await settle();
    expect(tries).toBe(1);
    for (const [minutes, expected] of [[1, 2], [5, 3], [15, 4], [60, 4]] as const) {
      clock.advance(minutes * 60_000);
      await kiln.tick();
      await until(() => tries === expected);
      await settle();
      expect(tries).toBe(expected);
    }
    expect(said()).toHaveLength(2);
    expect(said()[1]).toContain("Kiln stopped trying");
    // A later push starts the tries over.
    fail = false;
    const run = kiln.runs.list({ workItemId: wi.id })[0]!;
    const { run: next } = await kiln.runs.followup(run.id, { message: "one more change", by: "a@acme.test" });
    for (let i = 0; i < 200 && !kiln.workflow.get(wi.id)!.pr; i++) await new Promise((r) => setTimeout(r, 25));
    expect(kiln.workflow.get(wi.id)!.pr).toBeDefined();
    expect(kiln.runs.get(next.id)!.artifacts.some((a) => a.kind === "pr")).toBe(true);
    expect(turns).toBe(2);
  });

  it("keeps a reply that arrives while the pull request is being opened", async () => {
    let turns = 0;
    const { kiln, forge, harness, start, say } = sessionKiln(async (ctx) => {
      turns += 1;
      if (turns === 1) return { summary: "Looked around." };
      return edit(ctx);
    });
    const open = forge.openPullRequest.bind(forge);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let opening = false;
    forge.openPullRequest = async (input) => {
      opening = true;
      await gate;
      return open(input);
    };
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const run = kiln.runs.list({ workItemId: wi.id })[0]!;
    await kiln.runs.followup(run.id, { message: "now fix it", by: "a@acme.test" });
    for (let i = 0; i < 200 && !opening; i++) await new Promise((r) => setTimeout(r, 25));
    expect(opening).toBe(true);
    await say("and the footer");
    expect(kiln.workflow.get(wi.id)!.session?.pending.map((m) => m.text)).toEqual(["and the footer"]);
    release();
    for (let i = 0; i < 200 && harness.started.length < 3; i++) await new Promise((r) => setTimeout(r, 25));
    expect(harness.started.at(-1)!.prompt).toContain("and the footer");
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(kiln.workflow.get(wi.id)!.pr).toBeDefined();
  });

  it("leaves a cancelled task without a pull request", async () => {
    const { kiln, forge, start } = sessionKiln(edit);
    forge.openPullRequest = async () => {
      throw new Error("HTTP 502 from the forge");
    };
    const wi = await start();
    await waitFor(kiln, wi.id, ["handed_off"]);
    await kiln.workflow.cancel(wi.id, "a@acme.test");
    let tries = 0;
    forge.openPullRequest = async () => {
      tries += 1;
      throw new Error("unexpected");
    };
    await kiln.tick();
    await kiln.workflow.ensureSessionPullRequest(wi.id);
    await settle();
    expect(tries).toBe(0);
  });

  it("never holds up the tick while a turn is running", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const { kiln, start } = sessionKiln(async (ctx) => {
      await gate;
      return edit(ctx);
    });
    const wi = await start();
    await waitFor(kiln, wi.id, ["building"]);
    const ticked = await Promise.race([kiln.tick().then(() => true), new Promise((r) => setTimeout(() => r(false), 2000))]);
    expect(ticked).toBe(true);
    release();
    expect((await waitFor(kiln, wi.id, ["handed_off"])).pr).toBeDefined();
  });
});
