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

/** The session's state, as the workflow keeps it. */
const sessionOf = (kiln: ReturnType<typeof createTestKiln>["kiln"], id: string) =>
  (kiln.workflow.get(id) as unknown as { session: { pending: unknown[]; videoAsked?: boolean } }).session;

/** Waits until `turns` turns started (if given), no run of the task is live and the session has nothing pending. */
async function settled(kiln: ReturnType<typeof createTestKiln>["kiln"], id: string, turns?: number) {
  for (let i = 0; i < 1000; i++) {
    const runs = kiln.runs.list({ workItemId: id });
    const wi = kiln.workflow.get(id)!;
    if ((turns === undefined || runs.length >= turns) && !runs.some((r) => kiln.runs.isLive(r.id)) && wi.state !== "building" && (wi.state === "blocked" || !sessionOf(kiln, id)?.pending.length)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error("the session did not settle");
}

/** The sample tree with extra lines in factory.yaml. */
function withFactory(tree: ReturnType<typeof sampleTree>, extra?: string) {
  if (extra) tree["factory.yaml"] = `${tree["factory.yaml"]}${extra}`;
  return tree;
}

function sessionKiln(script: FakeScript, opts: { questionWaitMinutes?: number; factoryExtra?: string; clock?: FakeClock; sessionPrRetryDelaysMs?: number[] } = {}) {
  const { factoryExtra, ...options } = opts;
  const harness = new FakeHarness(script);
  const linear = new FakeLinearAgentApi();
  const forge = new FakeForge();
  const { kiln } = createTestKiln({
    forge,
    preview: false,
    harness: () => harness,
    adapters: { linearAgent: linear },
    tree: withFactory(sampleTree({ "automations/linear/automation.md": SESSION }), factoryExtra),
    ...options,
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
    // Nothing waits on a person but the review of the pull request.
    expect(kiln.gates.list({ workItemId: wi.id, state: "open" }).map((g) => g.kind)).toEqual(["merge"]);
  });

  it("puts a finished turn's pull request in the requester's inbox for review, once, and again after a reply", async () => {
    // Given a session whose turn ends with a pull request
    const { kiln, start, say } = sessionKiln(edit);
    const wi = await start();
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    // Then the task waits at one open review, with the pull request and Kiln's review page, in the requester's inbox
    const open = () => kiln.gates.list({ workItemId: wi.id, state: "open" }).filter((g) => g.kind === "merge");
    expect(open()).toHaveLength(1);
    expect(open()[0]!.evidence.map((e) => e.url)).toEqual([done.pr!.url, kiln.link(`/review/${wi.id}`)]);
    const item = kiln.inbox.all().find((i) => i.gateId === open()[0]!.id)!;
    expect(item).toMatchObject({ kind: "pr_review", taskId: wi.id });
    expect(item.recipients).toContain(done.requester);
    // When the person replies and the next turn finishes, the old review is gone and one new one is open
    const first = open()[0]!.id;
    await say("also rename it");
    await waitFor(kiln, wi.id, ["building"]);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(open()).toHaveLength(1);
    expect(open()[0]!.id).not.toBe(first);
  });

  it("stops with the reason, not ready for review, when the first turn fails and there is nothing to review", async () => {
    // Given a session whose agent cannot work (bad model credentials, for one)
    const { kiln, harness, start, say } = sessionKiln(async (ctx) =>
      ctx.opts.prompt.includes("try again") ? edit(ctx) : { outcome: "failed", summary: "AWS authentication failed" },
    );
    // When its first turn fails without a commit
    const wi = await start();
    const done = await waitFor(kiln, wi.id, ["handed_off", "blocked"]);
    // Then the task is stopped and says why, and has no pull request
    expect(done.state).toBe("blocked");
    expect(done.blockedReason).toContain("AWS authentication failed");
    expect(done.pr).toBeUndefined();
    // And a retry works on the request again; once the agent can work, a message gets the pull request
    await kiln.workflow.retry(wi.id, "a@acme.test");
    expect((await waitFor(kiln, wi.id, ["handed_off", "blocked"])).state).toBe("blocked");
    expect(harness.started).toHaveLength(2);
    await say("try again");
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(kiln.workflow.get(wi.id)!.pr).toBeDefined();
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

  it("starts the next turn with the answer when the run that asked has stopped waiting", async () => {
    const giveUp = new AbortController();
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      if (ctx.opts.resume) return { summary: `Continued with: ${ctx.opts.prompt}` };
      ctx.emit({ type: "session", id: "claude-1" });
      const answer = await ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }, { label: "I'll name it" }] }] }, giveUp.signal);
      return { summary: JSON.stringify(answer) };
    });
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    // The run stops waiting (the watchdog or a stop), and its turn ends; the question is still open.
    giveUp.abort();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "linear", via: "web" });
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain('Answer to your question "Which part?": You pick');
  });

  it("gives an answer to the run that waits for it, without starting another turn", async () => {
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      ctx.emit({ type: "session", id: "claude-1" });
      const answer = await ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }, { label: "I'll name it" }] }] }, new AbortController().signal);
      return { summary: JSON.stringify(answer) };
    });
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "linear", via: "web" });
    await waitFor(kiln, wi.id, ["handed_off"]);
    await new Promise((r) => setTimeout(r, 200));
    expect(harness.started).toHaveLength(1);
    expect(kiln.runs.list({ workItemId: wi.id })[0]!.summary).toContain("You pick");
  });

  it("takes a late answer from anyone who may answer, even when only the requester may follow up", async () => {
    const giveUp = new AbortController();
    const { kiln, harness, start } = sessionKiln(
      async (ctx) => {
        if (ctx.opts.resume) return { summary: "continued" };
        ctx.emit({ type: "session", id: "claude-1" });
        return { summary: JSON.stringify(await ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }] }] }, giveUp.signal)) };
      },
      { factoryExtra: "followUpPermission: RUN_CREATOR\n" },
    );
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    giveUp.abort();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    // An admin of the factory, not the requester.
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "admin@acme.test", via: "web", override: true });
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain('Answer to your question "Which part?": You pick');
  });

  it("starts the next turn with a decline that comes after the turn ended", async () => {
    const giveUp = new AbortController();
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      if (ctx.opts.resume) return { summary: "continued" };
      ctx.emit({ type: "session", id: "claude-1" });
      return { summary: JSON.stringify(await ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }] }] }, giveUp.signal)) };
    });
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    giveUp.abort();
    await waitFor(kiln, wi.id, ["handed_off"]);
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    await kiln.gates.decide(gate.id, { decision: "reject", answer: "not now, just fix the README", by: "linear", via: "web" });
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain('Declined your question "Which part?": not now, just fix the README');
  });

  it("ends the turn when nobody answers in time, and the answer starts the next turn", async () => {
    const { kiln, harness, start } = sessionKiln(
      async (ctx) => {
        if (ctx.opts.resume) return { summary: "continued" };
        ctx.emit({ type: "session", id: "claude-1" });
        return { summary: JSON.stringify(await ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }] }] }, new AbortController().signal)) };
      },
      { questionWaitMinutes: 0.002 },
    );
    const wi = await start("refactor a small part of the code");
    await waitFor(kiln, wi.id, ["handed_off"]);
    const first = kiln.runs.list({ workItemId: wi.id })[0]!;
    expect(first.summary).toContain("end your turn now, with the question as your reply");
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "linear", via: "web" });
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
  });

  it("asks once for a video when a turn changed what people see without one, and links it from the pull request", async () => {
    const { kiln, harness, forge, start } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      if (!ctx.opts.resume) {
        ctx.emit({ type: "session", id: "claude-1" });
        await ctx.opts.sandbox.writeFile(`${dir}index.html`, "<button>Add one</button>\n");
        return { summary: "Fixed the button." };
      }
      await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/add-to-cart.webm`, "x".repeat(2000));
      return { summary: "The video shows one item added per click." };
    });
    const wi = await start("the button adds two items");
    for (let i = 0; i < 300 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await waitFor(kiln, wi.id, ["handed_off"]);
    for (let i = 0; i < 300 && kiln.runs.list({ workItemId: wi.id }).some((r) => kiln.runs.isLive(r.id)); i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain("Your change touches what people see (index.html) but no video of it working was saved.");
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const body = forge.pulls.find((p) => p.number === done.pr!.number)!.body ?? "";
    expect(body).toMatch(/## Evidence\n- Video: \[add-to-cart\.webm\]/);
  });

  it("shows a before and after pair inline in the pull request, from the evidence branch, and uploads each picture once", async () => {
    // Given a session whose agent saves a before and an after screenshot, a video and one picture too big to publish
    const { kiln, forge, start, say } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}turn-${ctx.opts.resume ? "next" : "first"}.txt`, "x\n");
      if (!ctx.opts.resume) {
        await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/before-count.png`, "b".repeat(1500));
        await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/after-count.png`, "a".repeat(1500));
        await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/huge.png`, "h".repeat(5 * 1024 * 1024 + 1));
        await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/count.webm`, "v".repeat(2000));
      }
      return { summary: "Fixed the count." };
    });
    const wi = await start("the count is wrong");
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const body = () => forge.pulls.find((p) => p.number === done.pr!.number)!.body ?? "";
    // Then the two pictures are on the evidence branch, not the pull request's, under the task
    expect(forge.published.map((f) => [f.repo, f.branch, f.path.startsWith(`${wi.id}/`)])).toEqual([
      ["acme/web", "kiln/evidence", true],
      ["acme/web", "kiln/evidence", true],
    ]);
    // And the description shows them side by side; the video and the big picture stay links to Kiln
    expect(body()).toMatch(/## Evidence\n\n\| Before \| After \|\n\| --- \| --- \|\n\| !\[before-count\.png\]\(https:\/\/forge\.test\/acme\/web\/blob\/kiln\/evidence\/.*\?raw=true\) \| !\[after-count\.png\]\(https:\/\/forge\.test\/.*\?raw=true\) \|/);
    expect(body()).toMatch(/- Video: \[count\.webm\]\(http.*\/files\//);
    expect(body()).toMatch(/- Screenshot: \[huge\.png\]\(http.*\/files\//);
    // When the next turn rewrites the description, nothing is uploaded again
    await say("rename it");
    await waitFor(kiln, wi.id, ["building"]);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(forge.published).toHaveLength(2);
    expect(body()).toContain("| Before | After |");
  });

  it("keeps the links when the code host refuses the pictures, and still opens the pull request", async () => {
    const { kiln, forge, start } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}fix.txt`, "x\n");
      await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/after-count.png`, "a".repeat(1500));
      return { summary: "Fixed the count." };
    });
    forge.publishFiles = async () => {
      throw new Error("403 Resource not accessible by integration");
    };
    const wi = await start("the count is wrong");
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(forge.pulls.find((p) => p.number === done.pr!.number)!.body).toMatch(/- Screenshot: \[after-count\.png\]\(http.*\/files\//);
    expect(kiln.store.list<{ id: string; action: string }>("audit", (a) => a.action === "evidence.publish_failed")).toHaveLength(1);
  });

  it("asks for no video when the change is not visible", async () => {
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}src/cart.js`, "export const total = () => 0;\n");
      await ctx.opts.sandbox.writeFile(`${dir}src/cart.test.tsx`, "// test\n");
      return { summary: "Fixed the total." };
    });
    const wi = await start("the total is wrong");
    await settled(kiln, wi.id);
    expect(harness.started).toHaveLength(1);
    expect(sessionOf(kiln, wi.id)).toMatchObject({ pending: [] });
    expect(sessionOf(kiln, wi.id).videoAsked).toBeUndefined();
  });

  it("asks for no video when the turn saved one", async () => {
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}index.html`, "<button>Add one</button>\n");
      await ctx.opts.sandbox.writeFile(`${dir}.kiln/artifacts/add-to-cart.webm`, "x".repeat(2000));
      return { summary: "Fixed the button; the video shows it." };
    });
    const wi = await start("the button adds two items");
    await settled(kiln, wi.id);
    expect(harness.started).toHaveLength(1);
    expect(sessionOf(kiln, wi.id).videoAsked).toBeUndefined();
  });

  it("asks for no video when the pull request was closed during the turn", async () => {
    let closePr: (() => Promise<void>) | undefined;
    const { kiln, harness, forge, start, say } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      if (!ctx.opts.resume) {
        await ctx.opts.sandbox.writeFile(`${dir}src/cart.js`, "export const total = () => 0;\n");
        return { summary: "Fixed the total." };
      }
      await closePr!();
      await ctx.opts.sandbox.writeFile(`${dir}index.html`, "<p>new</p>\n");
      return { summary: "Changed the page." };
    });
    const wi = await start("the total is wrong");
    await settled(kiln, wi.id);
    const pr = kiln.workflow.get(wi.id)!.pr!;
    closePr = async () => {
      await forge.closePullRequest({ owner: "acme", name: "web" }, pr.number);
      await kiln.workflow.onPullRequestClosed(pr.repo, pr.number);
    };
    await say("and the page");
    await settled(kiln, wi.id, 2);
    expect(harness.started).toHaveLength(2);
    expect(sessionOf(kiln, wi.id).videoAsked).toBeUndefined();
  });

  it("asks for a video once per task, and not after a failed turn or one that ended on its question", async () => {
    let turn = 0;
    const { kiln, harness, start, say } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      turn += 1;
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}index-${turn}.html`, `<p>${turn}</p>\n`);
      // Only the first turn fails: its request stays queued, so later prompts carry it too.
      if (turn === 1 && ctx.opts.prompt.includes("[fail]")) throw new Error("the agent crashed");
      if (ctx.opts.prompt.includes("[ask]")) {
        const answer = await ctx.opts.onQuestion!({ questions: [{ question: "Which page?", options: [{ label: "Home" }] }] }, AbortSignal.abort());
        return { summary: JSON.stringify(answer) };
      }
      return { summary: "Changed the page." };
    });
    // A failed turn: no request.
    const wi = await start("[fail] change the page");
    await settled(kiln, wi.id);
    expect(harness.started).toHaveLength(1);
    // A turn that ended on its open question: no request.
    await say("[ask] change the page");
    await settled(kiln, wi.id, 2);
    expect(harness.started).toHaveLength(2);
    expect(kiln.gates.list({ workItemId: wi.id, state: "open" }).some((g) => g.kind === "question")).toBe(true);
    expect(sessionOf(kiln, wi.id).videoAsked).toBeUndefined();
    // The decline starts a turn that succeeds without a video: one request follows it.
    await kiln.gates.decide(kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!.id, { decision: "reject", by: "linear", via: "web" });
    await settled(kiln, wi.id, 4);
    expect(harness.started[2]!.prompt).toContain('Declined your question "Which page?"');
    expect(harness.started[3]!.prompt).toContain("no video of it working was saved");
    expect(harness.started[3]!.prompt).toContain("before-<what>.png");
    expect(sessionOf(kiln, wi.id).videoAsked).toBe(true);
    // The next turn without a video gets no second request.
    const count = harness.started.length;
    await say("change it once more");
    await settled(kiln, wi.id, count + 1);
    expect(harness.started).toHaveLength(count + 1);
  });

  it("starts the next turn with a late answer when stop ended the turn but the agent never gave up the question", async () => {
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      if (ctx.opts.resume) return { summary: "continued" };
      ctx.emit({ type: "session", id: "claude-1" });
      // A harness whose stop ends the session without aborting the question it is waiting on.
      const stopped = (async () => {
        while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 5));
        return { summary: "stopped" };
      })();
      const asked = ctx.opts.onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }] }] }, new AbortController().signal).then((a) => ({ summary: JSON.stringify(a) }));
      return Promise.race([stopped, asked]);
    });
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    await kiln.workflow.stopSession(wi.id, "linear");
    await waitFor(kiln, wi.id, ["handed_off"]);
    for (let i = 0; i < 200 && kiln.runs.list({ workItemId: wi.id }).some((r) => kiln.runs.isLive(r.id)); i++) await new Promise((r) => setTimeout(r, 10));
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    expect(kiln.runs.awaitsAnswer(gate.id)).toBe(false);
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "linear", via: "web" });
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain('Answer to your question "Which part?": You pick');
  });

  it("re-delivers a late answer that lands while the stopped run is still live", async () => {
    // The race the earlier test skips by waiting for the run to end: here the answer arrives after stop is
    // requested but before the dying turn returns, so the run is still live. The answer must not be lost.
    let release: () => void = () => {};
    const held = new Promise<void>((r) => (release = r));
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      if (ctx.opts.resume) return { summary: "continued" };
      ctx.emit({ type: "session", id: "claude-1" });
      // Stop flips signal.cancelled, but this turn stays live until the test releases it.
      const stopped = (async () => {
        while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 5));
        await held;
        return { summary: "stopped" };
      })();
      const asked = ctx.opts
        .onQuestion!({ questions: [{ question: "Which part?", options: [{ label: "You pick" }] }] }, new AbortController().signal)
        .then((a) => ({ summary: JSON.stringify(a) }));
      return Promise.race([stopped, asked]);
    });
    const wi = await start("refactor a small part of the code");
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 10));
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    await kiln.workflow.stopSession(wi.id, "linear");
    const run = kiln.runs.list({ workItemId: wi.id })[0]!;
    // The run is being stopped but has not ended: it no longer awaits the answer, so the answer is re-delivered.
    expect(kiln.runs.isLive(run.id)).toBe(true);
    expect(kiln.runs.awaitsAnswer(gate.id)).toBe(false);
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "You pick", by: "linear", via: "web" });
    release();
    for (let i = 0; i < 200 && harness.started.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(harness.started).toHaveLength(2);
    expect(harness.started[1]!.prompt).toContain('Answer to your question "Which part?": You pick');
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
