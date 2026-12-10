import { FakeHarness, type FakeScript } from "@kiln/harness";
import { FakeForge, FakeLinearAgentApi, type IncomingEvent } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { createTestKiln, sampleTree, waitFor } from "./testing";

const ev = (
  event: string,
  data: IncomingEvent["data"],
  deliveryId: string,
): IncomingEvent => ({ provider: "linear", event, data, deliveryId });
const SESSION =
  "---\nagent: implement\nsession: true\ntriggers:\n  - provider: linear\n    event: agent_session_created\n---\n";

/** The sample tree with extra lines in factory.yaml. */
function withFactory(tree: ReturnType<typeof sampleTree>, extra?: string) {
  if (extra) tree["factory.yaml"] = `${tree["factory.yaml"]}${extra}`;
  return tree;
}

function sessionKiln(script: FakeScript, opts: { questionWaitMinutes?: number; factoryExtra?: string } = {}) {
  const harness = new FakeHarness(script);
  const linear = new FakeLinearAgentApi();
  const forge = new FakeForge();
  const { kiln } = createTestKiln({
    forge,
    preview: false,
    harness: () => harness,
    adapters: { linearAgent: linear },
    ...(opts.questionWaitMinutes !== undefined ? { questionWaitMinutes: opts.questionWaitMinutes } : {}),
    tree: withFactory(sampleTree({ "automations/linear/automation.md": SESSION }), opts.factoryExtra),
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

  it("asks for no video when the change is not visible, or the turn already saved one", async () => {
    const { kiln, harness, start } = sessionKiln(async (ctx) => {
      const dir = ctx.opts.cwd ? `${ctx.opts.cwd}/` : "";
      ctx.emit({ type: "session", id: "claude-1" });
      await ctx.opts.sandbox.writeFile(`${dir}src/cart.js`, "export const total = () => 0;\n");
      await ctx.opts.sandbox.writeFile(`${dir}src/cart.test.tsx`, "// test\n");
      return { summary: "Fixed the total." };
    });
    const wi = await start("the total is wrong");
    await waitFor(kiln, wi.id, ["handed_off"]);
    await new Promise((r) => setTimeout(r, 200));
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
});
