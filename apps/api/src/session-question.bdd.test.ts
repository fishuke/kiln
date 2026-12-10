import { issueToken, type Scope } from "@kiln/auth";
import { createTestKiln, FakeClock, sampleTree, type Gate, type Run, type WorkItem } from "@kiln/engine";
import { FakeHarness, type FakeScript } from "@kiln/harness";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";

/**
 * Feature: an agent's question in a Simple factory (issue 63)
 *
 *   As a person who started a task in a Simple factory,
 *   when the agent asks me a question in the inbox,
 *   I want my answer to reach the agent and the work to carry on,
 *   however long I took to answer.
 *
 * Tasks are created and questions answered through the HTTP API, like the web app does: POST /api/v1/work-items and
 * the inbox's Decide page, POST /api/v1/gates/:id/decide. Stopping the agent and changing the factory's settings use
 * the engine directly.
 */

const QUESTION = "Which part should I refactor?";
const OPTIONS = [
  { label: "You pick, low-risk", description: "I choose one small, self-contained spot" },
  { label: "I'll name it", description: "You give the file, module or issue number" },
];
const STALL_MINUTES = 30;

const until = async (ok: () => boolean, what: string, ms = 10_000) => {
  const start = Date.now();
  while (!ok()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting until ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** The agent: asks once, then works with the answer. A later turn (resumed) reports what it was told. */
function agent(giveUp?: AbortSignal): FakeScript {
  return async (ctx) => {
    if (ctx.opts.resume) return { summary: `Continued with: ${ctx.opts.prompt}` };
    ctx.emit({ type: "session", id: "claude-1" });
    ctx.emit({ type: "message", text: "The request carries no spec or issue." });
    const answer = await ctx.opts.onQuestion!({ questions: [{ question: QUESTION, options: OPTIONS }] }, giveUp ?? new AbortController().signal);
    if ("denied" in answer) return { summary: `No answer: ${answer.denied}` };
    return { summary: `Refactored with the answer: ${answer.answers[QUESTION]}` };
  };
}

function givenASimpleFactory(script: FakeScript, opts: { questionWaitMinutes?: number } = {}) {
  const clock = new FakeClock();
  const harness = new FakeHarness(script);
  const tree = sampleTree();
  tree["factory.yaml"] = `${tree["factory.yaml"]}flow: simple\n`;
  const t = createTestKiln({ harness: () => harness, tree, preview: false, clock, runStallMinutes: STALL_MINUTES, runWatchdogMs: 5, ...opts });
  const app = createApp(t.kiln);
  const token = (subject: string, scopes: Scope[]) =>
    issueToken(t.kiln.store, { name: subject, subject, grants: [...scopes.map((scope) => ({ scope, factory: "*" })), { scope: "read" as Scope, factory: "*" }] }).token;
  const post = async <T>(path: string, who: string, body: unknown, scopes: Scope[] = ["send", "decide:question"]): Promise<T> => {
    const res = await app.request(path, { method: "POST", headers: { authorization: `Bearer ${token(who, scopes)}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    if (res.status >= 300) throw new Error(`${path}: ${res.status} ${await res.text()}`);
    return (await res.json()) as T;
  };
  const kiln = t.kiln;
  const runs = (wi: WorkItem) => kiln.runs.list({ workItemId: wi.id });
  const steps = {
    harness,
    runs,
    async aPersonStartsATask(who: string, title: string) {
      return post<WorkItem>("/api/v1/work-items", who, { factory: "webapp", title, body: title });
    },
    async theAgentAsks(wi: WorkItem): Promise<Gate> {
      await until(() => kiln.gates.list({ workItemId: wi.id, state: "open" }).some((g) => g.kind === "question"), "the agent asks");
      return kiln.gates.list({ workItemId: wi.id, state: "open" }).find((g) => g.kind === "question")!;
    },
    async minutesPass(minutes: number) {
      // In steps, each long enough for the watchdog (every 5 ms) to look at the clock many times.
      for (let left = minutes; left > 0; left -= 15) {
        clock.advance(Math.min(15, left) * 60_000);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async theyAnswerInTheInbox(gate: Gate, who: string, answer: string) {
      return post<Gate>(`/api/v1/gates/${gate.id}/decide`, who, { decision: "answer", answer });
    },
    async theyDeclineInTheInbox(gate: Gate, who: string, reason: string) {
      return post<Gate>(`/api/v1/gates/${gate.id}/decide`, who, { decision: "reject", answer: reason });
    },
    /** No second turn starts within a moment. */
    async noMoreTurns(n: number) {
      await new Promise((r) => setTimeout(r, 300));
      expect(harness.started).toHaveLength(n);
    },
    async theTurnEnds(wi: WorkItem) {
      await until(() => kiln.workflow.get(wi.id)!.state === "handed_off" && !runs(wi).some((r) => kiln.runs.isLive(r.id)), "the turn ends");
    },
    async turnsStarted(n: number) {
      await until(() => harness.started.length >= n, `${n} turns started`);
    },
    isRunning: (r: Run) => kiln.runs.isActive(r.id),
    kiln,
  };
  return steps;
}

describe("Feature: an agent's question in a Simple factory", () => {
  it("Scenario: the person answers after the stall limit, and the agent carries on in the same turn", async () => {
    // Given a Simple factory whose runs are stopped after 30 minutes without activity
    const s = givenASimpleFactory(agent());
    // And a person started the task "refactor a small part of the code"
    const wi = await s.aPersonStartsATask("alice@acme.test", "refactor a small part of the code");
    // When the agent asks which part to refactor
    const gate = await s.theAgentAsks(wi);
    expect(gate.title).toBe(QUESTION);
    // And 45 minutes pass before anyone answers
    await s.minutesPass(45);
    // Then the agent is still waiting, not stopped for inactivity
    expect(s.runs(wi).filter(s.isRunning)).toHaveLength(1);
    // When the person picks "You pick, low-risk" in the inbox
    await s.theyAnswerInTheInbox(gate, "alice@acme.test", "You pick, low-risk");
    await s.theTurnEnds(wi);
    // Then the agent got the answer in the same turn and finished it
    const [run] = s.runs(wi);
    expect(run!.status).toBe("succeeded");
    expect(run!.summary).toBe("Refactored with the answer: You pick, low-risk");
    expect(run!.error).toBeUndefined();
    // And no second turn starts
    await s.noMoreTurns(1);
  });

  it("Scenario: the turn stopped while waiting, and a late answer starts the next turn with it", async () => {
    // Given a Simple factory and a task whose agent asked a question
    const stop = new AbortController();
    const s = givenASimpleFactory(agent(stop.signal));
    const wi = await s.aPersonStartsATask("alice@acme.test", "refactor a small part of the code");
    const gate = await s.theAgentAsks(wi);
    // And the turn stopped before anyone answered (a stop, a timeout or a restart)
    stop.abort();
    await s.theTurnEnds(wi);
    // When the person answers in the inbox
    await s.theyAnswerInTheInbox(gate, "alice@acme.test", "You pick, low-risk");
    // Then the session's next turn starts with the answer
    await s.turnsStarted(2);
    expect(s.harness.started[1]!.prompt).toContain(`Answer to your question "${QUESTION}": You pick, low-risk`);
    await s.theTurnEnds(wi);
    expect(s.runs(wi).every((r) => r.status === "succeeded")).toBe(true);
  });

  it("Scenario: a teammate, not the requester, answers a late question", async () => {
    // Given a Simple factory where only the requester may send follow-ups
    const stop = new AbortController();
    const s = givenASimpleFactory(agent(stop.signal));
    const tree = sampleTree();
    tree["factory.yaml"] = `${tree["factory.yaml"]}flow: simple\nfollowUpPermission: RUN_CREATOR\n`;
    expect(s.kiln.defs.apply(tree, { author: "test" }).ok).toBe(true);
    expect(s.kiln.runs.mayFollowUpTask({ factory: "webapp", definitionSha: s.kiln.defs.require("webapp").appliedSha!, requester: "alice@acme.test" }, "bob@acme.test")).toBe(false);
    // And the agent's turn stopped while its question was open
    const wi = await s.aPersonStartsATask("alice@acme.test", "refactor a small part of the code");
    const gate = await s.theAgentAsks(wi);
    stop.abort();
    await s.theTurnEnds(wi);
    // When a teammate answers it in the inbox
    await s.theyAnswerInTheInbox(gate, "bob@acme.test", "You pick, low-risk");
    // Then the next turn starts with the answer anyway
    await s.turnsStarted(2);
    expect(s.harness.started[1]!.prompt).toContain("You pick, low-risk");
  });

  it("Scenario: the turn stopped while waiting, and a late decline starts the next turn with it", async () => {
    // Given a task whose agent asked a question, and whose turn stopped before anyone answered
    const stop = new AbortController();
    const s = givenASimpleFactory(agent(stop.signal));
    const wi = await s.aPersonStartsATask("alice@acme.test", "refactor a small part of the code");
    const gate = await s.theAgentAsks(wi);
    stop.abort();
    await s.theTurnEnds(wi);
    // When the person declines it in the inbox with a reason
    await s.theyDeclineInTheInbox(gate, "alice@acme.test", "not now, just fix the README");
    // Then the next turn starts with the decline
    await s.turnsStarted(2);
    expect(s.harness.started[1]!.prompt).toContain(`Declined your question "${QUESTION}": not now, just fix the README`);
  });

  it("Scenario: nobody answers in time, so the agent ends its turn; the answer later starts the next turn", async () => {
    // Given a Simple factory whose runs wait a short while for answers
    const s = givenASimpleFactory(agent(), { questionWaitMinutes: 0.002 });
    const wi = await s.aPersonStartsATask("alice@acme.test", "refactor a small part of the code");
    const gate = await s.theAgentAsks(wi);
    // When nobody answers within the wait
    await s.theTurnEnds(wi);
    // Then the agent is told to end its turn with the question, not to guess, and its run slot is free
    expect(s.runs(wi)[0]!.summary).toContain("Do not guess: end your turn now");
    // When the person answers later
    await s.theyAnswerInTheInbox(gate, "alice@acme.test", "You pick, low-risk");
    // Then the next turn starts with the answer
    await s.turnsStarted(2);
    expect(s.harness.started[1]!.prompt).toContain(`Answer to your question "${QUESTION}": You pick, low-risk`);
  });
});
