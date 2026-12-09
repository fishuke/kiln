import type { HarnessAdapter, HarnessSession } from "@kiln/harness";
import { describe, expect, it } from "vitest";
import { parseActions } from "./agent-foreman";
import { createTestKiln, sampleTree, waitFor } from "./testing";
import { C, type ForemanEvent } from "./types";

const agentTree = (extra = "") => sampleTree({ "factory.yaml": sampleTree()["factory.yaml"]!.replace("budgets:", `foreman: { mode: agent${extra} }\nbudgets:`) });

async function settle(kiln: ReturnType<typeof createTestKiln>["kiln"], id: string) {
  // Turns and runs chain through events; wait until nothing is queued or running.
  for (let i = 0; i < 400; i++) {
    const queued = kiln.store.list<ForemanEvent>(C.foremanEvents, (e) => e.workItemId === id).length;
    const live = kiln.runs.list({ workItemId: id }).some((r) => r.status === "running");
    if (!queued && !live) return;
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("agent foreman", { timeout: 60_000 }, () => {
  it("plans, dispatches, narrates and hands off, one turn per event", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Remember banned users", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"], 45_000);
    const runs = kiln.runs.list({ workItemId: wi.id }).sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    expect(runs.filter((r) => r.stage !== "foreman").map((r) => r.agent)).toEqual(["triage", "implement", "review"]);
    expect(runs.filter((r) => r.stage === "foreman")).toHaveLength(4);
    expect(done.pr).toBeDefined();
    expect(done.tasks?.every((t) => t.status === "done")).toBe(true);
    expect(done.conversation.filter((m) => m.role === "foreman").map((m) => m.text)).toContain("On it: Remember banned users.");
    // Subagents report to the foreman, not to the requester.
    expect(done.conversation.some((m) => m.role === "agent")).toBe(false);
    expect(kiln.runs.list({ workItemId: wi.id }).find((r) => r.agent === "implement")!.title).toBe("Implement Remember banned users");
    const merge = kiln.gates.list({ workItemId: wi.id, state: "open" });
    expect(merge.map((g) => g.kind)).toEqual(["merge"]);
    expect(merge[0]!.question).toContain("Review focus: the remembered-list storage.");
    expect(done.conversation.filter((m) => m.role === "system").map((m) => m.text)).toContain("Completed Triage the request (1/4)");
  });

  it("asks a person, waits at no cost, and continues with the answer", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Remember lists [ask]", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    for (let i = 0; i < 200 && !kiln.gates.list({ workItemId: wi.id, state: "open" }).length; i++) await new Promise((r) => setTimeout(r, 25));
    await settle(kiln, wi.id);
    const turns = kiln.workflow.get(wi.id)!.foreman!.turns;
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    expect(gate.questions?.[0]?.options).toEqual(["Per server", "Global"]);
    await new Promise((r) => setTimeout(r, 200));
    expect(kiln.workflow.get(wi.id)!.foreman!.turns).toBe(turns);
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "Per server" });
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.foreman!.turns).toBeGreaterThan(turns);
  });

  it("sends a person's message to the agent that has the context", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Footer link", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["handed_off"]);
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "also add a test for the mobile layout" });
    await waitFor(kiln, wi.id, ["building", "reviewing"]);
    await settle(kiln, wi.id);
    const implement = kiln.runs
      .list({ workItemId: wi.id })
      .filter((r) => r.agent === "implement")
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    expect(implement).toHaveLength(2);
    expect(implement[1]!.continuationOf).toBe(implement[0]!.id);
    expect(implement[1]!.startState.prompt).toContain("also add a test for the mobile layout");
  });

  it("picks up after a restart instead of stopping", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Saved carts", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan: { mode: "agent", cursor: 0, stages: [] }, foreman: { turns: 3, idleTurns: 0, failedTurns: 0 } });
    expect(kiln.workflow.recoverInterrupted()).toEqual({ resumed: [wi.id], stopped: [] });
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.conversation.map((m) => m.text)).toContain("Picking up where I left off.");
  });

  it("after a restart, hears which runs the restart cut off", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const sha = kiln.defs.require("webapp").appliedSha!;
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Saved carts", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan: { mode: "agent", cursor: 0, stages: [] }, foreman: { turns: 3, idleTurns: 0, failedTurns: 0 } });
    const run = await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "build it", push: false });
    // The server died mid-run: the run is saved as running, then the restart ends it.
    kiln.store.put(C.runs, { ...run, status: "running", workItemId: wi.id, stage: "build", finishedAt: undefined });
    // Every reading of the clock is a moment later, as on a real server where startup takes time.
    let t = Date.parse("2030-01-01T00:00:00Z");
    const { kiln: restarted } = createTestKiln({ tree: agentTree(), preview: false, store: kiln.store, clock: { now: () => new Date((t += 1000)) } });
    expect(restarted.recoverInterrupted()).toMatchObject({ runs: [run.id], resumed: [wi.id] });
    const told = restarted.store.list<ForemanEvent>(C.foremanEvents, (e) => e.workItemId === wi.id && e.type === "restarted");
    expect(told.map((e) => e.text)).toEqual([`Kiln restarted while this task was working. Runs cut off: implement (${run.id}). Decide what to run again.`]);
  });

  it("stops at the restart limit when restarts keep cutting off its runs, and counts afresh once the task moves on", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Saved carts", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    const cutOff = (turns: number) =>
      kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", blockedReason: undefined, plan: { mode: "agent", cursor: 0, stages: [] }, foreman: { turns, idleTurns: 0, failedTurns: 0 } });
    // Runs that never end, so nothing finishes between the two restarts.
    const stalled: HarnessAdapter = { type: "fake", start: () => new Promise<HarnessSession>(() => undefined) };
    // Each restart lands on a later foreman turn, as it does when the foreman starts the run again; it is still the same work.
    const restartAt = (turns: number) => {
      cutOff(turns);
      return createTestKiln({ tree: agentTree(), preview: false, store: kiln.store, restartResumes: 1, harness: () => stalled }).kiln.recoverInterrupted();
    };
    expect(restartAt(3)).toMatchObject({ resumed: [wi.id] });
    expect(restartAt(4)).toMatchObject({ workItems: [wi.id], resumed: [] });
    expect(kiln.workflow.get(wi.id)).toMatchObject({ state: "blocked", blockedReason: expect.stringMatching(/2 times in a row while this task was at the foreman's work/) });

  });

  // Each of these, read by the foreman's next turn, shows the task moved on after the restart (ADR-025).
  const movedOn: { name: string; event?: ForemanEvent["type"]; ciWait?: boolean }[] = [
    { name: "a run that finished", event: "run_finished" },
    { name: "a person's message", event: "message" },
    { name: "a gate decision", event: "gate_decided" },
    { name: "a CI wait that finished", ciWait: true },
  ];
  for (const c of movedOn) {
    it(`counts restarts afresh after ${c.name}, but not before the restart or on a nudge`, async () => {
      const { kiln } = createTestKiln({ tree: agentTree(), preview: false });
      const wi = await kiln.workflow.create({ factory: "webapp", title: "Saved carts", body: "", source: { provider: "api" }, requester: "a@acme.test" });
      const at = (s: number) => new Date(Date.parse("2020-01-01T00:00:00Z") + s * 1000).toISOString();
      const event = (type: ForemanEvent["type"], s: number) => kiln.store.put<ForemanEvent>(C.foremanEvents, { id: `fev_${type}_${s}`, workItemId: wi.id, at: at(s), type, text: type });
      const cutOff = () =>
        kiln.store.put(C.workItems, {
          ...kiln.workflow.get(wi.id)!,
          state: "building",
          plan: { mode: "agent", cursor: 0, stages: [] },
          foreman: { turns: 3, idleTurns: 0, failedTurns: 0 },
          restarts: { at: "the foreman's work", count: 1 },
          blockedReason: c.ciWait ? "waiting for CI" : undefined,
        });
      // Before the restart, or a nudge after it: the count stays.
      cutOff();
      if (c.event) event(c.event, 1);
      event("restarted", 2);
      event("nudge", 3);
      if (c.ciWait) kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, blockedReason: undefined });
      await kiln.workflow.advance(wi.id);
      expect(kiln.workflow.get(wi.id)?.restarts).toEqual({ at: "the foreman's work", count: 1 });

      // After the restart: the count starts afresh.
      cutOff();
      event("restarted", 4);
      if (c.event) event(c.event, 5);
      await kiln.workflow.advance(wi.id);
      expect(kiln.workflow.get(wi.id)?.restarts).toBeUndefined();
    });
  }

  it("stops with a clear reason at the turn limit", async () => {
    const { kiln } = createTestKiln({ tree: agentTree(", maxTurns: 2"), preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Big change", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const stuck = await waitFor(kiln, wi.id, ["blocked"]);
    expect(stuck.blockedReason).toMatch(/2 turns/);
    expect(kiln.gates.list({ workItemId: wi.id, state: "open" }).map((g) => g.name)).toEqual(["foreman-stuck"]);
  });
});

describe("parseActions", () => {
  it("accepts the documented actions and names what is wrong", () => {
    expect(parseActions({ say: "hi", tasks: [{ title: "Triage" }], dispatch: [{ agent: "triage", brief: "look" }] })).toMatchObject({ ok: true, actions: { tasks: [{ title: "Triage", status: "todo" }] } });
    const bad = parseActions({ dispatch: [{ agent: "triage" }] });
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toMatch(/dispatch\.0\.brief/);
  });
});
