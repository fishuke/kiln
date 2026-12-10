import { ClaudeCodeAdapter } from "@kiln/harness";
import { FakeForge, FakeLinearAgentApi, type IncomingEvent } from "@kiln/integrations";
import { createTestKiln, sampleTree, waitFor } from "@kiln/engine";
import { describe, expect, it } from "vitest";

/**
 * A real Claude Code session asks with AskUserQuestion, waits for a person, and carries on with the answer.
 * Needs the `claude` CLI with working credentials (Anthropic or Bedrock) on the host: KILN_LIVE_CLAUDE=1 pnpm vitest run e2e/live-session-question.test.ts
 */
const live = process.env.KILN_LIVE_CLAUDE === "1";
const SESSION = "---\nagent: implement\nsession: true\ntriggers:\n  - provider: linear\n    event: agent_session_created\n---\n";
const ASK =
  "Before you do anything else, use the AskUserQuestion tool exactly once to ask: \"Which color should I use?\" with the options \"Blue\" and \"Green\". " +
  "Then write only the chosen color to a file named color.txt and end your reply with: COLOR=<the chosen color>.";
const model = process.env.KILN_LIVE_MODEL ?? "claude-haiku-4-5";

function liveKiln() {
  const tree = sampleTree({ "automations/linear/automation.md": SESSION });
  tree["factory.yaml"] = tree["factory.yaml"]!.replace("model: claude-sonnet-5-5", `model: ${model}`);
  const { kiln } = createTestKiln({
    forge: new FakeForge(),
    preview: false,
    harness: () => new ClaudeCodeAdapter("claude"),
    adapters: { linearAgent: new FakeLinearAgentApi() },
    tree,
    // A short stall limit: before the fix, waiting for the person tripped it.
    runStallMinutes: 0.1,
    runWatchdogMs: 500,
  });
  return kiln;
}

const event = (data: IncomingEvent["data"]): IncomingEvent => ({ provider: "linear", event: "agent_session_created", data, deliveryId: `c-${Math.random()}` });

async function openQuestion(kiln: ReturnType<typeof liveKiln>, id: string) {
  for (let i = 0; i < 600; i++) {
    const g = kiln.gates.list({ workItemId: id, state: "open" }).find((x) => x.kind === "question");
    if (g) return g;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("the agent never asked its question");
}

describe.skipIf(!live)("live Claude session questions", () => {
  it("waits past the stall limit for the answer, then continues with it", async () => {
    const kiln = liveKiln();
    const { started } = await kiln.automations.handle(event({ issueId: "i1", title: "Pick a color", body: ASK, text: ASK, sessionId: "as1" }));
    const wi = started[0]!;
    const gate = await openQuestion(kiln, wi.id);
    expect(gate.title).toMatch(/color/i);
    // Three times the stall limit.
    await new Promise((r) => setTimeout(r, 18_000));
    expect(kiln.runs.list({ workItemId: wi.id }).some((r) => kiln.runs.isActive(r.id))).toBe(true);
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "Green", by: "linear", via: "web" });
    const done = await waitFor(kiln, wi.id, ["handed_off", "blocked"], 240_000);
    const runs = kiln.runs.list({ workItemId: wi.id });
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe("succeeded");
    expect(runs[0]!.summary).toMatch(/COLOR=Green/i);
    expect(done.state).toBe("handed_off");
    await kiln.runs.releaseSession(wi.id);
  }, 300_000);

  it("starts the next turn with the answer when the run stopped waiting", async () => {
    const kiln = liveKiln();
    const { started } = await kiln.automations.handle(event({ issueId: "i2", title: "Pick a color", body: ASK, text: ASK, sessionId: "as2" }));
    const wi = started[0]!;
    const gate = await openQuestion(kiln, wi.id);
    await kiln.workflow.stopSession(wi.id, "linear");
    await waitFor(kiln, wi.id, ["handed_off", "blocked"], 120_000);
    await kiln.gates.decide(gate.id, { decision: "answer", answer: "Green", by: "linear", via: "web" });
    for (let i = 0; i < 300 && kiln.runs.list({ workItemId: wi.id }).length < 2; i++) await new Promise((r) => setTimeout(r, 200));
    for (let i = 0; i < 1200 && kiln.runs.list({ workItemId: wi.id }).some((r) => kiln.runs.isLive(r.id)); i++) await new Promise((r) => setTimeout(r, 200));
    const runs = kiln.runs.list({ workItemId: wi.id });
    expect(runs).toHaveLength(2);
    const next = runs.find((r) => r.startState.prompt.includes('Answer to your question "Which color should I use?": Green'));
    expect(next?.status).toBe("succeeded");
    expect(next?.summary).toMatch(/COLOR=Green/i);
    await kiln.runs.releaseSession(wi.id);
  }, 300_000);
});
