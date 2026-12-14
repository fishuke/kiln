import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeProvider, heuristicRule, type FakeRule } from "@kiln/decide";
import { treeSha, type ResolvedAgent } from "@kiln/definitions";
import { FakeHarness, type HarnessAdapter, type HarnessSession, type StartOptions } from "@kiln/harness";
import { FakeForge } from "@kiln/integrations";
import type { SandboxProvider, SandboxSpec } from "@kiln/sandbox";
import { FakeSandboxProvider } from "@kiln/sandbox/testing";
import { describe, expect, it } from "vitest";
import { classifyError, KilnError } from "./errors";
import { fakeAgents, fakeAgentScript } from "./fake-agents";
import { validateFiles } from "./factory-files";
import { runState, taskStage } from "./run-state";
import { parseTicketRef } from "./tasks";
import type { AppRunHost } from "./run-definition";
import { C, type Run } from "./types";
import { createTestKiln, sampleTree, waitFor } from "./testing";

const fake = new FakeHarness(fakeAgentScript);

describe("errors and retries", () => {
  it("classifies errors into FAILED and ERROR codes", () => {
    expect(classifyError(new Error("monthly budget of $10 for x reached"))).toMatchObject({ code: "budget_exceeded", retryable: false });
    expect(classifyError(new Error("socket hang up"))).toMatchObject({ code: "resource_unavailable", retryable: true });
    expect(classifyError(new Error("git clone https://x failed: nope"))).toMatchObject({ code: "environment_setup_failed" });
    expect(classifyError(new KilnError("integration_not_configured", "no slack"))).toMatchObject({ code: "integration_not_configured", retryable: false });
    expect(classifyError(new Error("something odd"))).toMatchObject({ code: "internal_error", retryable: true });
  });

  it("rides out a restart: network errors retry quietly and the task carries on without asking anyone", async () => {
    let starts = 0;
    const down: HarnessAdapter = {
      type: "fake",
      start: async (opts) => {
        starts += 1;
        // The egress proxy is down for the first five starts, as during a deploy.
        if (starts > 1 && starts <= 6)
          throw new Error(
            "git push failed: fatal: unable to access 'https://github.com/acme/web/': Failed to connect to kiln-egress-proxy port 3128 after 1 ms: Couldn't connect to server",
          );
        return fake.start(opts);
      },
    };
    const { kiln } = createTestKiln({ harness: () => down, preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Add a footer link", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    for (let i = 0; i < 200 && !["handed_off", "blocked", "failed"].includes(kiln.workflow.get(wi.id)!.state); i++) {
      await kiln.tick();
      await new Promise((r) => setTimeout(r, 25));
    }
    const done = kiln.workflow.get(wi.id)!;
    expect(done.state).toBe("handed_off");
    expect(kiln.gates.list({ workItemId: wi.id }).filter((g) => g.kind === "question")).toEqual([]);
    expect(done.conversation.some((m) => /egress-proxy|Stopped/.test(m.text))).toBe(false);
  });

  it("retries a retryable platform error on the same run and reports the final state", async () => {
    let starts = 0;
    const flaky: HarnessAdapter = {
      type: "fake",
      start: async (opts) => {
        starts += 1;
        if (starts < 3) throw new Error("ECONNRESET talking to the model");
        return fake.start(opts);
      },
    };
    const { kiln } = createTestKiln({ harness: () => flaky });
    const sha = kiln.defs.require("webapp").appliedSha!;
    const run = await kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt: "route this", push: false });
    expect(run).toMatchObject({ status: "succeeded", attempt: 3 });
    expect(kiln.runs.events(run.id).filter((e) => e.type === "retry")).toHaveLength(2);
    expect(kiln.runs.list().filter((r) => r.agent === "foreman")).toHaveLength(1);
  });

  it("does not retry user-side errors; they end FAILED with a code", async () => {
    const broken: HarnessAdapter = { type: "fake", start: async () => Promise.reject(new KilnError("insufficient_credits", "the provider quota is used up")) };
    const { kiln } = createTestKiln({ harness: () => broken });
    const run = await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "foreman", prompt: "x", push: false });
    expect(run).toMatchObject({ status: "failed", attempt: 1, error: { code: "insufficient_credits", retryable: false } });
    expect(runState(run)).toBe("FAILED");
  });
});

describe("recovering after a restart", () => {
  it("stops runs a restart cut off and picks their tasks up again where they were", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const sha = kiln.defs.require("webapp").appliedSha!;
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Save room lists",
      body: "- whitelist",
      source: { provider: "api" },
      requester: "a@acme.test",
    });
    const ciWait = await kiln.workflow.create({ factory: "webapp", title: "Wait for CI", body: "- x", source: { provider: "api" }, requester: "a@acme.test" });
    const done = await kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt: "build it", push: false });
    // What the store holds when the server dies mid-build: a run saved as running and its open command question.
    kiln.store.put(C.runs, { ...done, status: "running", workItemId: wi.id, finishedAt: undefined });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "triaging" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(ciWait.id)!, state: "building", blockedReason: "waiting for CI" });
    const gate = await kiln.gates.open({
      workItem: kiln.workflow.get(wi.id)!,
      kind: "question",
      name: "command-approval",
      title: "Allow build to run a risky command?",
      runId: done.id,
      command: "rm -rf node_modules",
    });

    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store });
    expect(restarted.recoverInterrupted()).toEqual({ runs: [done.id], workItems: [], resumed: [wi.id] });

    expect(restarted.runs.get(done.id)).toMatchObject({ status: "blocked", error: { code: "interrupted_by_restart" } });
    expect(restarted.runs.events(done.id).at(-1)).toMatchObject({ type: "finished", text: "blocked" });
    expect(restarted.gates.get(gate.id)).toMatchObject({ state: "expired", decidedBy: "kiln:restart" });
    expect(restarted.workflow.get(ciWait.id)?.state).toBe("building");
    const finished = await waitFor(restarted, wi.id, ["handed_off"]);
    expect(finished.conversation.map((m) => m.text)).toContain("Kiln restarted while this task was working. Picking up again at the start.");
    expect(finished.restarts).toBeUndefined();
  });

  it("picks up at the stage that was cut off, and stops instead once restarts keep cutting off the same stage", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    const plan = { mode: "foreman", cursor: 1, stages: [{ id: "triage", kind: "triage" }, { id: "build", kind: "build", agent: "implement" }, { id: "handoff", kind: "handoff", action: "handoff" }] };
    const cutOff = () => kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan, triage: { kind: "feature", size: "s" } });
    cutOff();
    const recover = () => createTestKiln({ preview: false, store: kiln.store, restartResumes: 1 }).kiln;
    // A store that already holds a restart at this stage: the next restart there is one too many.
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, restarts: { at: "stage build", count: 1 } });
    const stopped = recover();
    expect(stopped.recoverInterrupted()).toEqual({ runs: [], workItems: [wi.id], resumed: [] });
    expect(stopped.workflow.get(wi.id)).toMatchObject({ state: "blocked", blockedReason: expect.stringMatching(/restarted 2 times in a row while this task was at stage build/) });

    // Somewhere else, the count starts afresh and the task picks up at the stage it was at.
    cutOff();
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, blockedReason: undefined, restarts: { at: "stage triage", count: 1 } });
    const resumed = recover();
    expect(resumed.recoverInterrupted()).toEqual({ runs: [], workItems: [], resumed: [wi.id] });
    await waitFor(resumed, wi.id, ["handed_off"]);
    expect(resumed.runs.list({ workItemId: wi.id }).map((r) => r.agent)).not.toContain("triage");
  });

  it("picks review up again from reviewing, and records each pick-up in the audit log", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    const plan = { mode: "foreman", cursor: 0, stages: [{ id: "review", kind: "review", agent: "review", advisory: true }, { id: "handoff", kind: "handoff", action: "handoff" }] };
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "reviewing", plan, triage: { kind: "feature", size: "s" } });
    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store });
    expect(restarted.recoverInterrupted()).toEqual({ runs: [], workItems: [], resumed: [wi.id] });
    await waitFor(restarted, wi.id, ["handed_off"]);
    expect(restarted.auditLog().filter((a) => a.action === "work_item.resumed_after_restart")).toMatchObject([{ actor: "kiln:restart", target: wi.id, details: { at: "stage review", count: 1 } }]);
  });

  it("counts afresh after a restart cut off the last stage and it then finished", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    const plan = { mode: "foreman", cursor: 0, stages: [{ id: "handoff", kind: "handoff", action: "handoff" }] };
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan, triage: { kind: "feature", size: "s" } });
    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store });
    expect(restarted.recoverInterrupted().resumed).toEqual([wi.id]);
    await waitFor(restarted, wi.id, ["handed_off"]);
    // The step that handed off has returned once its advance settles.
    await restarted.workflow.advance(wi.id);
    expect(restarted.workflow.get(wi.id)?.restarts).toBeUndefined();
  });

  it("counts afresh as soon as the cut-off stage finishes, before the next stage starts", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    const plan = { mode: "foreman", cursor: 0, stages: [{ id: "build", kind: "build", agent: "implement" }, { id: "review", kind: "review", agent: "review", advisory: true }, { id: "handoff", kind: "handoff", action: "handoff" }] };
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan, triage: { kind: "feature", size: "s" } });
    // The review agent never ends, so the task stays at review: the build stage is done and the next one has started.
    const agents = fakeAgents();
    const stalled: HarnessAdapter = { type: "fake", start: () => new Promise<HarnessSession>(() => undefined) };
    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store, harness: (type, agentType) => (agentType === "REVIEW" ? stalled : agents(type, agentType)) });
    expect(restarted.recoverInterrupted().resumed).toEqual([wi.id]);
    expect(restarted.workflow.get(wi.id)?.restarts).toEqual({ at: "stage build", count: 1 });
    const reviewing = await waitFor(restarted, wi.id, ["reviewing"]);
    expect(reviewing.restarts).toBeUndefined();
  });

  it("with restartResumes 0, always stops as before", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "triaging" });
    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store, restartResumes: 0 });
    expect(restarted.recoverInterrupted()).toEqual({ runs: [], workItems: [wi.id], resumed: [] });
    expect(restarted.workflow.get(wi.id)).toMatchObject({ state: "blocked", blockedReason: expect.stringMatching(/picking up after a restart is turned off/) });
  });

  it("counts restarts afresh once a person retries a task that hit the limit", async () => {
    const { kiln } = createTestKiln({ preview: false, restartResumes: 1 });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Save room lists", body: "- whitelist", source: { provider: "api" }, requester: "a@acme.test" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "blocked", blockedReason: "Kiln restarted 2 times", restarts: { at: "the start", count: 2 } });
    await kiln.workflow.retry(wi.id, "a@acme.test");
    expect(kiln.workflow.get(wi.id)?.restarts).toBeUndefined();
  });

  it("stops a session's turn instead of picking it up: the person sends the next message", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Chat", body: "hi", source: { provider: "api" }, requester: "a@acme.test" });
    kiln.store.put(C.workItems, { ...kiln.workflow.get(wi.id)!, state: "building", plan: { mode: "session", cursor: 0, stages: [{ id: "session", kind: "build", agent: "implement" }] }, session: { turns: 1, pending: [] } });
    const { kiln: restarted } = createTestKiln({ preview: false, store: kiln.store });
    expect(restarted.recoverInterrupted()).toEqual({ runs: [], workItems: [wi.id], resumed: [] });
    expect(restarted.workflow.get(wi.id)).toMatchObject({ state: "blocked", blockedReason: expect.stringMatching(/restarted/) });
  });
});

describe("the command guard's verdict for a run", () => {
  it("asks nobody: a risky command runs and is recorded, a blocked one stays blocked, each on the run's events", async () => {
    // What the Claude Code hook's request does while the run is live.
    const harness = new FakeHarness(async (ctx) => {
      const run = kiln.runs.get(ctx.opts.env!.KILN_RUN_ID!)!;
      expect(kiln.runs.settleGuard(run, "ask_human", "git push")).toEqual({ verdict: "allow" });
      expect(kiln.runs.settleGuard(run, "block", "rm -rf /")).toEqual({ verdict: "block" });
      expect(kiln.runs.settleGuard(run, "allow", "ls")).toEqual({ verdict: "allow" });
      return { summary: "done" };
    });
    const { kiln } = createTestKiln({ preview: false, harness: () => harness });
    const run = await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.list()[0]!.appliedSha!, agent: "foreman", prompt: "go", push: false });
    expect(run.status).toBe("succeeded");
    const guard = kiln.runs.events(run.id).filter((e) => e.type === "guard");
    expect(guard.map((e) => e.text)).toEqual([
      "ask_human, allowed in the sandbox: git push",
      "block: rm -rf /",
    ]);
    // A run on a remote worker has no sandbox here; the rule is the same, whatever the worker's stored backend says.
    const on = (backend: string) => ({ ...run, workerId: kiln.workers.connect({ workerId: `w-${backend}`, backend, maxConcurrent: 1, owner: "admin@acme.test" }).id });
    expect(kiln.runs.settleGuard(on("docker"), "ask_human", "git push").verdict).toBe("allow");
    expect(kiln.runs.settleGuard(on("direct"), "block", "rm -rf /").verdict).toBe("block");
    // A worker record stored with the removed direct backend still lists.
    expect(kiln.workers.connected().map((w) => w.backend)).toEqual(expect.arrayContaining(["docker", "direct"]));
    expect(kiln.gates.list().filter((g) => g.command)).toEqual([]);
  });
});

describe("sandboxes only (ADR-017)", () => {
  const sha = (kiln: ReturnType<typeof createTestKiln>["kiln"]) => kiln.defs.list()[0]!.appliedSha!;
  const neverRuns = () => new FakeHarness(async () => {
    throw new Error("the agent must not run without a sandbox");
  });

  it("rejects backend: local on apply and keeps the last valid definition", () => {
    const { kiln } = createTestKiln({ preview: false });
    const before = sha(kiln);
    const result = kiln.defs.apply(sampleTree({ "runners/host.yaml": "image: node:22\nbackend: local\n" }), { author: "test" });
    expect(result).toMatchObject({ ok: false, keptSha: before });
    expect(result.ok ? [] : result.errors).toEqual([expect.stringMatching(/runners\/host\.yaml:2: backend: local is no longer supported.*docker.*kubernetes/)]);
  });

  it("loads a definition stored with backend: local, lists its runs and work items, and fails a run on that runner clearly", async () => {
    const { kiln } = createTestKiln({ preview: false, harness: neverRuns });
    // What an older server stored: the same record apply writes, with a runner on the host.
    const tree = sampleTree({ "runners/host.yaml": "image: node:22\nbackend: local\n", "agents/implement/agent.md": "---\nagentType: IMPLEMENT\nrunner: host\n---\nImplement.\n" });
    const old = treeSha(tree);
    kiln.store.put(C.definitions, { id: old, factory: "webapp", tree, author: "old", createdAt: "2026-10-01T00:00:00.000Z", valid: true, errors: [] });
    kiln.store.put(C.factories, { ...kiln.defs.require("webapp"), appliedSha: old });
    expect(kiln.defs.current("webapp").parsed.runners.host).toMatchObject({ backend: "local" });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Old", body: "", source: { provider: "api" }, requester: "alice" });
    const run = await kiln.runs.execute({ factory: "webapp", sha: old, agent: "implement", prompt: "go", workItem: wi, push: false });
    expect(run.status).not.toBe("succeeded");
    expect(run.error).toMatchObject({ code: "environment_setup_failed", message: expect.stringMatching(/backend: local.*Docker or Kubernetes sandboxes only/) });
    expect(kiln.runs.list({}).map((r) => r.id)).toContain(run.id);
    expect(kiln.workflow.list().map((w) => w.id)).toContain(wi.id);
  });

  it("fails clearly, and never on the host, when the server has no backend for the run", async () => {
    const { kiln } = createTestKiln({ preview: false, harness: neverRuns, sandboxes: {} });
    const run = await kiln.runs.execute({ factory: "webapp", sha: sha(kiln), agent: "foreman", prompt: "go", push: false });
    expect(run.error).toMatchObject({ code: "environment_setup_failed", message: expect.stringMatching(/^Kiln needs Docker running to start a sandbox: this server has no docker sandbox backend/) });
    // A runner that names a backend this server does not have is not moved to another one.
    const k8s = createTestKiln({ preview: false, harness: neverRuns, tree: sampleTree({ "runners/pods.yaml": "image: node:22\nbackend: kubernetes\n", "agents/foreman/agent.md": "---\nagentType: FOREMAN\nrunner: pods\n---\nCoordinate.\n" }) }).kiln;
    const other = await k8s.runs.execute({ factory: "webapp", sha: sha(k8s), agent: "foreman", prompt: "go", push: false });
    expect(other.error?.message).toMatch(/^Kiln needs a reachable Kubernetes cluster to start a sandbox: this server has no kubernetes sandbox backend \(it has: docker\)/);
  });

  it("ignores a team's default sandbox host saved as local", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const team = kiln.teams.list()[0]!;
    kiln.teams.updateSettings(team.id, { defaultSandboxHost: "local" }, "admin@acme.test");
    const run = await kiln.runs.execute({ factory: "webapp", sha: sha(kiln), agent: "foreman", prompt: "go", push: false });
    expect(run.status).toBe("succeeded");
  });
});

describe("default runner image", () => {
  it("uses KILN_RUNNER_IMAGE for agents without a runner, on the configured backend", async () => {
    const images: string[] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (images.push(spec.runner.image), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", defaultImage: "ghcr.io/acme/kiln-runner:1" });
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "foreman", prompt: "route this", push: false });
    expect(images).toEqual(["ghcr.io/acme/kiln-runner:1"]);
  });

  it("lets every run reach Kiln itself (the command guard and the Kiln MCP server) through the egress allowlist", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", publicUrl: "https://kiln-api.acme.test" });
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "foreman", prompt: "route this", push: false });
    expect(egress[0]).toContain("kiln-api.acme.test");
  });

  it("lets a run with Bedrock credentials reach Bedrock in their region", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker" });
    const sha = kiln.defs.require("webapp").appliedSha!;
    await kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt: "route this", push: false });
    expect(egress[0]!.filter((h) => h.includes("bedrock"))).toEqual([]);
    const team = kiln.teams.ensureDefaultTeam();
    kiln.vault.setModelKey(team.id, "bedrock", { accessKeyId: "AKIAEXAMPLE", secretAccessKey: "secretsecret", region: "eu-central-1" }, "a");
    await kiln.runs.execute({ factory: "webapp", sha, agent: "foreman", prompt: "route this", push: false });
    expect(egress[1]).toEqual(
      expect.arrayContaining(["bedrock-runtime.eu-central-1.amazonaws.com", "bedrock.eu-central-1.amazonaws.com", "bedrock-mantle.eu-central-1.api.aws"]),
    );
  });

  it("gives a sandbox the sandbox-facing API URL when one is set: localhost in a container is not Kiln (#156)", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", publicUrl: "http://localhost:4000", sandboxUrl: "http://host.docker.internal:4000" });
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "foreman", prompt: "route this", push: false });
    expect(egress[0]).toContain("host.docker.internal");
    expect(egress[0]).not.toContain("localhost");
  });

  it("lets a run reach the MCP servers its agent uses: URL servers and URL-valued secrets such as JIRA_BASE_URL (#44)", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const tree = sampleTree({ "agents/implement/agent.md": "---\nagentType: IMPLEMENT\nmcpServers: [jira, signoz, github]\n---\nBuild.\n" });
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", tree });
    const team = kiln.teams.ensureDefaultTeam();
    kiln.vault.set({ scope: "team", owner: team.id, name: "JIRA_BASE_URL", value: "https://acme.atlassian.test" }, "a");
    kiln.vault.set({ scope: "team", owner: team.id, name: "JIRA_EMAIL", value: "bot@acme.test" }, "a");
    kiln.vault.set({ scope: "team", owner: team.id, name: "JIRA_API_TOKEN", value: "jira-token-x" }, "a");
    kiln.vault.set({ scope: "team", owner: team.id, name: "SIGNOZ_API_KEY", value: "signoz-service-key" }, "a");
    kiln.mcp.create(team.id, { name: "signoz", url: "https://signoz-mcp.acme.test:8000/mcp", headers: { "SIGNOZ-API-KEY": "{{SIGNOZ_API_KEY}}" } }, "a");
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "implement", prompt: "x", push: false });
    expect(egress[0]).toEqual(expect.arrayContaining(["acme.atlassian.test", "signoz-mcp.acme.test"]));
    // github has no token, so the run skips it and gets no egress for it.
    expect(egress[0]).not.toContain("api.githubcopilot.com");
  });

  it("gives every agent the built-in servers the platform turned on, once their credentials exist", async () => {
    // Given a platform that turned Grafana on for everyone (KILN_DEFAULT_MCPS=grafana) and a factory that lists no servers
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const harness = new FakeHarness(async () => ({ summary: "done" }));
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", harness: () => harness, defaultMcps: ["grafana", "jira"] });
    const team = kiln.teams.ensureDefaultTeam();
    const sha = kiln.defs.require("webapp").appliedSha!;
    // When Grafana has no credentials yet, a run gets no Grafana server
    await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "x", push: false });
    expect((harness.started[0]!.mcpServers ?? []).map((s) => s.name)).not.toContain("grafana");
    // When the URL and a read-only token exist, every run gets it: read-only, and its host is reachable
    kiln.vault.set({ scope: "team", owner: team.id, name: "GRAFANA_URL", value: "https://grafana.acme.test" }, "a");
    kiln.vault.set({ scope: "team", owner: team.id, name: "GRAFANA_SERVICE_ACCOUNT_TOKEN", value: "glsa_test" }, "a");
    expect(kiln.mcp.builtins(team.id).find((b) => b.kiln_id === "grafana")).toMatchObject({ connected: true });
    await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "x", push: false });
    const grafana = (harness.started[1]!.mcpServers ?? []).find((s) => s.name === "grafana");
    expect(grafana).toMatchObject({ command: "mcp-grafana", args: ["--disable-write", "--usage-stats", "disabled"], env: { GRAFANA_URL: "https://grafana.acme.test", GRAFANA_SERVICE_ACCOUNT_TOKEN: "glsa_test" } });
    expect(egress[1]).toContain("grafana.acme.test");
    // And Jira, turned on too but without credentials, is left out
    expect((harness.started[1]!.mcpServers ?? []).map((s) => s.name)).not.toContain("jira");
  });

  it("gives a run Aikido's scanner with its token, and lets it reach Aikido and the scanner downloads (#89)", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const harness = new FakeHarness(async () => ({ summary: "done" }));
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", harness: () => harness, defaultMcps: ["aikido"] });
    const team = kiln.teams.ensureDefaultTeam();
    const sha = kiln.defs.require("webapp").appliedSha!;
    // Given no Aikido token, a run gets no Aikido server and no Aikido hosts
    await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "x", push: false });
    expect((harness.started[0]!.mcpServers ?? []).map((s) => s.name)).not.toContain("aikido");
    expect(egress[0]).not.toContain("ide.aikido.dev");
    // When the token exists, the run gets the server in the runner image, and every Aikido region and the scanner downloads are reachable
    kiln.vault.set({ scope: "team", owner: team.id, name: "AIKIDO_API_KEY", value: "aik_test" }, "a");
    expect(kiln.mcp.builtins(team.id).find((b) => b.kiln_id === "aikido")).toMatchObject({ connected: true });
    await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "x", push: false });
    expect((harness.started[1]!.mcpServers ?? []).find((s) => s.name === "aikido")).toMatchObject({ command: "aikido-mcp", env: { AIKIDO_API_KEY: "aik_test" } });
    for (const host of ["ide.aikido.dev", "bg.us.aikido.dev", "bg.me.aikido.dev", "bg.au.aikido.dev", "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com"]) expect(egress[1]).toContain(host);
  });

  it("lets a run reach a URL written into a command server's env or args, such as a self-hosted SigNoz (#51)", async () => {
    const egress: string[][] = [];
    const local = new FakeSandboxProvider();
    const recording: SandboxProvider = {
      name: "docker",
      create: (spec) => (egress.push(spec.runner.egress ?? []), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
      resume: (ref, spec, store) => local.resume(ref, spec, store),
    };
    const tree = sampleTree({ "agents/implement/agent.md": "---\nagentType: IMPLEMENT\nmcpServers: [signoz]\n---\nBuild.\n" });
    const { kiln } = createTestKiln({ sandboxes: { docker: recording }, defaultBackend: "docker", tree });
    const team = kiln.teams.ensureDefaultTeam();
    kiln.vault.set({ scope: "team", owner: team.id, name: "SIGNOZ_API_KEY", value: "signoz-service-key" }, "a");
    kiln.mcp.create(
      team.id,
      {
        name: "signoz",
        command: "signoz-mcp-server",
        args: ["--docs=https://docs.acme.test/x"],
        env: { SIGNOZ_URL: "https://signoz.acme.test", SIGNOZ_API_KEY: "{{SIGNOZ_API_KEY}}", LOG_LEVEL: "info" },
      },
      "a",
    );
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "implement", prompt: "x", push: false });
    expect(egress[0]).toEqual(expect.arrayContaining(["signoz.acme.test"]));
    // Only whole URL values count; an argument with a URL inside it adds nothing.
    expect(egress[0]).not.toContain("docs.acme.test");
  });

  it("runs a declared runner without an image on KILN_RUNNER_IMAGE; an explicit image still wins (#13)", async () => {
    const run = async (runnerYaml: string) => {
      const images: string[] = [];
      const local = new FakeSandboxProvider();
      const recording: SandboxProvider = {
        name: "docker",
        create: (spec) => (images.push(spec.runner.image), local.create({ ...spec, runner: { ...spec.runner, backend: "docker" } })),
        resume: (ref, spec, store) => local.resume(ref, spec, store),
      };
      const tree = sampleTree({ "runners/plain.yaml": runnerYaml, "agents/plain/agent.md": "---\nagentType: CUSTOM\nrunner: plain\n---\nDo it.\n" });
      const { kiln } = createTestKiln({ tree, sandboxes: { docker: recording }, defaultBackend: "docker", defaultImage: "ghcr.io/acme/kiln-runner:1" });
      await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "plain", prompt: "go", push: false });
      return images;
    };
    expect(await run("backend: docker\nsetupCommands: []\n")).toEqual(["ghcr.io/acme/kiln-runner:1"]);
    expect(await run("image: ghcr.io/acme/custom:2\nbackend: docker\n")).toEqual(["ghcr.io/acme/custom:2"]);
  });
});

describe("runs: sources, metadata, follow-ups, interrupts and subagent trees", () => {
  it("records source, title, creator, root and metadata, and rejects bad metadata", async () => {
    const { kiln } = createTestKiln();
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Footer",
      body: "",
      source: { provider: "slack", channel: "C1" },
      requester: "po@acme.test",
    });
    const run = await kiln.runs.execute({
      factory: "webapp",
      sha: wi.definitionSha,
      agent: "foreman",
      prompt: "go",
      workItem: wi,
      push: false,
      metadata: { ticket: "ENG-1" },
    });
    expect(run).toMatchObject({
      source: "SLACK",
      title: "Footer",
      creator: "po@acme.test",
      executor: "agent:foreman",
      rootRunId: run.id,
      metadata: { ticket: "ENG-1" },
      idleTimeoutMinutes: 10,
    });
    const second = await kiln.runs.execute({ factory: "webapp", sha: wi.definitionSha, agent: "foreman", prompt: "again", workItem: wi, push: false });
    expect(second.rootRunId).toBe(run.id);
    await expect(kiln.runs.execute({ factory: "webapp", sha: wi.definitionSha, agent: "foreman", prompt: "x", metadata: { "bad key!": "v" } })).rejects.toThrow(
      /metadata key/,
    );
    expect(kiln.runQuery.list({ metadata: { ticket: "ENG-1" } }).runs.map((r) => r.id)).toEqual([run.id]);
    expect(kiln.runQuery.list({ source: ["SLACK"], limit: 1 }).pageInfo.hasNextPage).toBe(true);
  });

  it("a follow-up on a finished run continues it; interrupt blocks a live one; cancel cascades to subagents", async () => {
    const tree = sampleTree({ "agents/helper/agent.md": "---\nagentType: CUSTOM\nspawnableBy: [implement]\n---\nHelp.\n" });
    const children: string[] = [];
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.includes("[hold]")) {
        if (ctx.opts.env?.KILN_AGENT_TYPE === "IMPLEMENT")
          children.push((await kiln.runs.spawn(ctx.opts.env.KILN_RUN_ID!, { agent: "helper", prompt: "[hold] help", wait: false })).id);
        while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 10));
        return { summary: "stopped" };
      }
      return { summary: `done: ${ctx.opts.prompt.split("\n").at(-1)}` };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, tree }));
    const sha = kiln.defs.require("webapp").appliedSha!;
    const first = await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "build it", push: false });
    const r = await kiln.runs.followup(first.id, { message: "also add a test", by: "alice" });
    expect(r.delivered).toBe("continued");
    expect(r.run).toMatchObject({ continuationOf: first.id, creator: "alice" });
    expect(r.run.startState.prompt).toContain("## Follow-up from alice");

    const parent = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "[hold] build", push: false });
    for (let i = 0; i < 200 && !children.length; i++) await new Promise((res) => setTimeout(res, 10));
    expect(children).toHaveLength(1);
    const child = kiln.runs.get(children[0]!)!;
    expect(child).toMatchObject({ parentRunId: parent.id, rootRunId: parent.id, source: "ORCHESTRATION", creator: "agent:implement", idleTimeoutMinutes: 60 });
    expect(kiln.runQuery.list({ ancestorRunId: parent.id }).runs.map((x) => x.id)).toEqual([child.id]);
    const cancelled = await kiln.runs.cancelTree(parent.id, "alice");
    expect(cancelled.sort()).toEqual([parent.id, child.id].sort());
    const finished = (id: string) => ["cancelled", "succeeded", "failed", "error"].includes(kiln.runs.get(id)!.status);
    for (let i = 0; i < 500 && !(finished(parent.id) && finished(child.id)); i++) await new Promise((res) => setTimeout(res, 10));
    expect(kiln.runs.get(parent.id)!.status).toBe("cancelled");
    expect(kiln.runs.get(child.id)!.status).toBe("cancelled");

    const live = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "foreman", prompt: "[hold] wait", push: false });
    for (let i = 0; i < 200 && !kiln.runs.isActive(live.id); i++) await new Promise((res) => setTimeout(res, 10));
    await kiln.runs.interrupt(live.id, "alice");
    for (let i = 0; i < 200 && kiln.runs.isActive(live.id); i++) await new Promise((res) => setTimeout(res, 10));
    expect(runState(kiln.runs.get(live.id)!)).toBe("BLOCKED");
    const timeline = kiln.runQuery.timeline(parent.id).map((e) => e.type);
    expect(timeline).toEqual(expect.arrayContaining(["created", "started", "spawn", "subagent.started", "subagent.finished", "finished"]));
    expect(kiln.runQuery.conversation(first.id).messages[1]).toMatchObject({ role: "user", text: "build it" });
    expect(kiln.runQuery.transcript(first.id)).toContain("## Prompt");
  });
});

describe("following up a run that is still starting", () => {
  it("steers it once its agent starts instead of continuing it in another run", async () => {
    const harness = new FakeHarness(async (ctx) => ({ summary: `heard: ${(await ctx.nextSteer(2000)) ?? "nothing"}` }));
    const { kiln } = createTestKiln({ harness: () => harness });
    const sha = kiln.defs.require("webapp").appliedSha!;
    const run = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "build", push: false });
    // The run exists, but its sandbox and agent are still being prepared.
    expect(kiln.runs.isActive(run.id)).toBe(false);
    const r = await kiln.runs.followup(run.id, { message: "use the brand colour", by: "alice" });
    expect(r).toMatchObject({ delivered: "steered", run: { id: run.id } });
    for (let i = 0; i < 500 && kiln.runs.get(run.id)!.status !== "succeeded"; i++) await new Promise((r) => setTimeout(r, 10));
    expect(kiln.runs.get(run.id)!.summary).toBe("heard: use the brand colour");
  });
});

describe("provided workspaces", () => {
  it("runs in a workspace someone else owns, under its own guard, and gives it back instead of destroying it", async () => {
    const shared = await new FakeSandboxProvider(mkdtempSync(join(tmpdir(), "kiln-shared-"))).create({
      runner: { image: "node:22", backend: "docker", setupCommands: [], egress: [] },
      repos: [],
    });
    await shared.exec("mkdir -p work && cd work && git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init", {
      trusted: true,
    });
    const released: string[] = [];
    const blocked: string[] = [];
    const harness = new FakeHarness(async ({ opts }) => {
      await opts.sandbox.exec("echo hi > note.txt", { cwd: opts.cwd });
      await opts.sandbox.exec("rm -rf /", { cwd: opts.cwd }).catch((err: Error) => blocked.push(err.message));
      return { summary: "ok" };
    });
    const { kiln } = createTestKiln({
      harness: () => harness,
      workspaces: {
        acquire: async (run) => (run.metadata?.workspace === "shared" ? { sandbox: shared, cwd: "work" } : undefined),
        release: async (run) => void released.push(run.id),
      },
    });
    const sha = kiln.defs.require("webapp").appliedSha!;
    const run = await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "write a note", push: false, metadata: { workspace: "shared" } });
    expect(run.status).toBe("succeeded");
    expect(await shared.readFile("work/note.txt")).toBe("hi\n");
    expect(blocked).toEqual(["blocked by guardrail: rm -rf /"]);
    expect(run.startState.repos).toEqual([{ name: "work", url: "", sha: expect.stringMatching(/^[0-9a-f]{40}$/) }]);
    expect(released).toEqual([run.id]);
    expect(existsSync(shared.workdir)).toBe(true);
    // A run the hook doesn't take gets its own sandbox as before.
    const own = await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "x", push: false });
    expect(own.status).toBe("succeeded");
    expect(released).toEqual([run.id]);
    await shared.destroy();
  });
});

describe("Studio App runs", () => {
  const agent = (name: string, over: Partial<ResolvedAgent> = {}): ResolvedAgent => ({
    name,
    agentType: "CUSTOM",
    harness: { type: "claude-code", model: "claude-sonnet-5-5" },
    instructions: `You are ${name}.\n\n## house-rules\n\nAlways write tests.`,
    skills: ["design"],
    spawnableBy: [],
    idleTimeoutMinutes: 10,
    credentialStrategy: "EXECUTOR",
    requiredRepos: [],
    secrets: [],
    mcpServers: [],
    ...over,
  });
  // The App's team is the test Kiln's default team, which `team` reads once the Kiln exists.
  const host = (team: () => string, monthlyUsd?: number): AppRunHost => ({
    definition: (id) => ({
      sha: `app-${id}-v1`,
      team: team(),
      agents: { general: agent("general"), helper: agent("helper", { spawnableBy: ["general"] }), stranger: agent("stranger") },
      skill: (_agent, name) => (name === "design" ? { body: "Use the design system.", description: "Design" } : undefined),
      ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
      env: { API_URL: "https://api.test", API_TOKEN: "app-secret-value" },
      secretValues: ["app-secret-value"],
    }),
  });

  it("resolves the App's agent, team, environment and skills, and redacts its secrets", async () => {
    const seen: StartOptions[] = [];
    const harness = new FakeHarness(async (ctx) => {
      seen.push(ctx.opts);
      ctx.emit({ type: "message", text: `token is ${ctx.opts.env?.API_TOKEN}` });
      return { summary: "done", costUsd: 1 };
    });
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    ({ kiln } = createTestKiln({ harness: () => harness, apps: host(() => kiln.teams.ensureDefaultTeam().id) }));
    const run = await kiln.runs.execute({ factory: "app:sa_1", app: "sa_1", sha: "", agent: "general", prompt: "build", push: false });
    expect(run).toMatchObject({
      status: "succeeded",
      app: "sa_1",
      factory: "app:sa_1",
      team: kiln.teams.ensureDefaultTeam().id,
      definitionSha: "app-sa_1-v1",
      model: "claude-sonnet-5-5",
    });
    expect(seen[0]!.instructions).toContain("Always write tests.");
    expect(seen[0]!.skills).toEqual([{ name: "design", body: "Use the design system.", description: "Design" }]);
    expect(seen[0]!.env).toMatchObject({ API_URL: "https://api.test", API_TOKEN: "app-secret-value" });
    expect(JSON.stringify(kiln.runs.events(run.id))).not.toContain("app-secret-value");
    expect(kiln.runs.decisionsFor(run)).toEqual({});
  });

  it("spawns only App agents whose spawnableBy allows the parent", async () => {
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt === "lead") {
        const id = ctx.opts.env!.KILN_RUN_ID!;
        const child = await kiln.runs.spawn(id, { agent: "helper", prompt: "help", wait: true });
        expect(child).toMatchObject({ app: "sa_1", factory: "app:sa_1", parentRunId: id, status: "succeeded" });
        await expect(kiln.runs.spawn(id, { agent: "stranger", prompt: "x" })).rejects.toThrow(/may not spawn stranger/);
      }
      return { summary: "done" };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, apps: host(() => kiln.teams.ensureDefaultTeam().id) }));
    const run = await kiln.runs.execute({ factory: "app:sa_1", app: "sa_1", sha: "", agent: "general", prompt: "lead", push: false });
    expect(run.status).toBe("succeeded");
  });

  it("stops at the App's monthly budget through the run budget check", async () => {
    const harness = new FakeHarness(async () => ({ summary: "done", costUsd: 3 }));
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    ({ kiln } = createTestKiln({ harness: () => harness, apps: host(() => kiln.teams.ensureDefaultTeam().id, 5) }));
    const go = () => kiln.runs.execute({ factory: "app:sa_1", app: "sa_1", sha: "", agent: "general", prompt: "build", push: false });
    expect((await go()).status).toBe("succeeded");
    expect((await go()).status).toBe("succeeded");
    await expect(go()).rejects.toMatchObject({ code: "budget_exceeded" });
  });

  it("skips the command guard for a cowboy App's run: no guard call, no guard hook", async () => {
    const shared = await new FakeSandboxProvider(mkdtempSync(join(tmpdir(), "kiln-cowboy-"))).create({
      runner: { image: "node:22", backend: "docker", setupCommands: [], egress: [] },
      repos: [],
    });
    await shared.exec("mkdir -p work", { trusted: true });
    const seen: StartOptions[] = [];
    const outputs: string[] = [];
    const harness = new FakeHarness(async (ctx) => {
      seen.push(ctx.opts);
      // The guard would block this; the command itself only prints.
      outputs.push((await ctx.opts.sandbox.exec("echo git push --force origin main", { cwd: ctx.opts.cwd })).stdout);
      return { summary: "done" };
    });
    const decide = new FakeProvider();
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const base = host(() => kiln.teams.ensureDefaultTeam().id);
    ({ kiln } = createTestKiln({
      harness: () => harness,
      decide: { primary: decide },
      publicUrl: "http://kiln.test",
      apps: { definition: (id) => ({ ...base.definition(id), unguarded: true }) },
      workspaces: { acquire: async () => ({ sandbox: shared, cwd: "work" }), release: async () => {} },
    }));
    const run = await kiln.runs.execute({ factory: "app:sa_1", app: "sa_1", sha: "", agent: "general", prompt: "build", push: false });
    expect(run.status).toBe("succeeded");
    expect(outputs).toEqual(["git push --force origin main\n"]);
    expect(decide.calls.filter((c) => c.decision === "command-guard")).toEqual([]);
    expect(seen[0]!.guardUrl).toBeUndefined();
    await shared.destroy();
  });

  it("refuses an App run on a server without Studio", async () => {
    const { kiln } = createTestKiln({});
    await expect(kiln.runs.execute({ factory: "app:sa_1", app: "sa_1", sha: "", agent: "general", prompt: "x", push: false })).rejects.toThrow(/no Studio/);
  });
});

describe("subagent names, forks and reports", () => {
  const tree = () => sampleTree({ "agents/helper/agent.md": "---\nagentType: CUSTOM\nspawnableBy: [implement]\n---\nHelp.\n" });
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 500 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
    expect(ok()).toBe(true);
  };

  it("addresses a subagent by a name unique in its tree, and a continuation keeps the name", async () => {
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.includes("[hold]")) while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 10));
      return { summary: "done" };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, tree: tree() }));
    const sha = kiln.defs.require("webapp").appliedSha!;
    const parent = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "[hold] build", push: false });
    await until(() => kiln.runs.isActive(parent.id));
    const child = await kiln.runs.spawn(parent.id, { agent: "helper", prompt: "look around", name: "researcher", wait: true });
    expect(child).toMatchObject({ name: "researcher", status: "succeeded" });
    expect(kiln.runs.byName(parent.id, "researcher")?.id).toBe(child.id);
    await expect(kiln.runs.spawn(parent.id, { agent: "helper", prompt: "again", name: "researcher" })).rejects.toThrow(/already has a run named researcher/);
    await expect(kiln.runs.spawn(parent.id, { agent: "helper", prompt: "x", name: "Not A Name" })).rejects.toThrow(/name/);
    const next = await kiln.runs.followup(child.id, { message: "dig deeper", by: "agent:implement" });
    expect(next.run.name).toBe("researcher");
    // From anywhere in the tree, the name means the latest run of that line of work.
    expect(kiln.runs.byName(child.id, "researcher")?.id).toBe(next.run.id);
    await kiln.runs.cancelTree(parent.id, "alice");
  });

  it("forks the parent's conversation into the child's prompt only when asked", async () => {
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.startsWith("[hold]")) {
        ctx.emit({ type: "message", text: "I will split this in two." });
        while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 10));
      }
      return { summary: "done" };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, tree: tree() }));
    const sha = kiln.defs.require("webapp").appliedSha!;
    const parent = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "[hold] build the pricing page", push: false });
    await until(() => kiln.runQuery.conversation(parent.id).messages.some((m) => m.text === "I will split this in two."));
    const forked = await kiln.runs.spawn(parent.id, { agent: "helper", prompt: "do the table", fork: true, wait: true });
    expect(forked.startState.prompt).toContain("## Conversation so far");
    expect(forked.startState.prompt).toContain("build the pricing page");
    expect(forked.startState.prompt).toContain("I will split this in two.");
    expect(forked.startState.prompt.trim().endsWith("do the table")).toBe(true);
    const fresh = await kiln.runs.spawn(parent.id, { agent: "helper", prompt: "do the footer", wait: true });
    expect(fresh.startState.prompt).toBe("do the footer");
    await kiln.runs.cancelTree(parent.id, "alice");
  });

  it("reports a finished child to its live parent, and continues a finished parent with the report", async () => {
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    const steered: string[] = [];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt.includes("[wait-report]")) {
        steered.push((await ctx.nextSteer(5000)) ?? "");
        return { summary: "parent done" };
      }
      if (ctx.opts.prompt.startsWith("[spawn-and-finish]") && !ctx.opts.prompt.includes("## Follow-up")) {
        await kiln.runs.spawn(ctx.opts.env!.KILN_RUN_ID!, { agent: "helper", prompt: "[slow-fail] the chart", name: "chart", report: true, wait: false });
        return { summary: "parent done early" };
      }
      if (ctx.opts.prompt.startsWith("[slow-fail]")) {
        await new Promise((r) => setTimeout(r, 300));
        throw new Error("the chart would not render");
      }
      return { summary: "built the table" };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, tree: tree() }));
    const sha = kiln.defs.require("webapp").appliedSha!;
    const parent = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "[wait-report] build", push: false });
    await until(() => kiln.runs.isActive(parent.id));
    await kiln.runs.spawn(parent.id, { agent: "helper", prompt: "the table", name: "table", report: true, wait: true });
    await until(() => steered.length === 1);
    expect(steered[0]).toContain("## Report from table");
    expect(steered[0]).toContain("Reason: finished");
    expect(steered[0]).toContain("built the table");
    await until(() => kiln.runs.get(parent.id)!.status === "succeeded");

    // The parent has finished before its child reports: the report continues it in a new run.
    const early = await kiln.runs.execute({ factory: "webapp", sha, agent: "implement", prompt: "[spawn-and-finish] build", push: false });
    expect(early.status).toBe("succeeded");
    await until(() => kiln.runs.list().some((r) => r.continuationOf === early.id));
    const continued = kiln.runs.list().find((r) => r.continuationOf === early.id)!;
    expect(continued.startState.prompt).toMatch(/## Report from chart[\s\S]*Reason: failed[\s\S]*would not render/);
  });

  it("reports a child's question to its parent", async () => {
    let kiln!: ReturnType<typeof createTestKiln>["kiln"];
    let steered: string[] = [];
    const harness = new FakeHarness(async (ctx) => {
      if (ctx.opts.prompt === "[hold] build") steered = ctx.steering;
      if (ctx.opts.prompt.startsWith("[hold]")) while (!ctx.signal.cancelled) await new Promise((r) => setTimeout(r, 10));
      return { summary: "done" };
    });
    ({ kiln } = createTestKiln({ harness: () => harness, tree: tree() }));
    const sha = kiln.defs.require("webapp").appliedSha!;
    const parent = await kiln.runs.startInBackground({ factory: "webapp", sha, agent: "implement", prompt: "[hold] build", push: false });
    await until(() => kiln.runs.isActive(parent.id));
    const child = await kiln.runs.spawn(parent.id, { agent: "helper", prompt: "[hold] logo", name: "logo", report: true, wait: false });
    await until(() => kiln.runs.isActive(child.id));
    await kiln.runs.reportQuestion(child.id, "Text logo or upload one?");
    await until(() => steered.length === 1);
    expect(steered[0]).toMatch(/## Report from logo[\s\S]*Reason: needs_input[\s\S]*Question: Text logo or upload one\?/);
    await kiln.runs.cancelTree(parent.id, "alice");
  });
});

describe("tasks", () => {
  it("maps states to stages, dispatches with a ticket, lists, patches, soft-deletes and finds by run", async () => {
    const { kiln } = createTestKiln({ preview: false });
    expect(parseTicketRef("linear:PAY-123", "https://linear.app/x/PAY-123")).toEqual({
      source: { provider: "linear", issueId: "PAY-123", url: "https://linear.app/x/PAY-123" },
      trackerKey: "PAY-123",
    });
    expect(taskStage({ state: "awaiting_spec" })).toBe("SPEC");
    expect(taskStage({ state: "blocked", stage: "review" })).toBe("REVIEW");
    const d = await kiln.tasks.dispatch("webapp", { prompt: "Fix typo in the footer", ticketRef: "linear:ENG-7", by: "po@acme.test" });
    expect(d).toMatchObject({ factory: "webapp", foremanAgent: "foreman", ticketRef: "linear:ENG-7" });
    const wi = await waitFor(kiln, d.taskId, ["handed_off"]);
    const task = kiln.tasks.get(wi.id);
    expect(task).toMatchObject({ stage: "REVIEW", ticketSource: "linear", ticketId: "ENG-7", author: "po@acme.test" });
    expect(task.outputs.map((o) => o.type)).toContain("PULL_REQUEST");
    expect(kiln.tasks.byRun(kiln.runs.list({ workItemId: wi.id })[0]!.id)?.id).toBe(wi.id);
    expect(kiln.tasks.list({ factory: "webapp", stage: ["REVIEW"] }).tasks.map((t) => t.id)).toEqual([wi.id]);
    expect(kiln.tasks.list({ q: "footer" }).tasks).toHaveLength(1);
    const moved = await kiln.tasks.patch(wi.id, { stage: "IMPLEMENT", title: "Fix the footer typo" }, "po@acme.test");
    expect(moved).toMatchObject({ stage: "IMPLEMENT", title: "Fix the footer typo" });
    const done = await kiln.tasks.patch(wi.id, { stage: "COMPLETE" }, "po@acme.test");
    expect(done).toMatchObject({ stage: "COMPLETE", state: "complete" });
    await kiln.tasks.remove(wi.id, "po@acme.test");
    expect(kiln.tasks.list({ factory: "webapp" }).tasks).toHaveLength(0);
    expect(() => kiln.tasks.get(wi.id)).toThrow(/unknown task/);
  });

  it("a task that changes no code asks to confirm it is done instead of opening a pull request or checking CI", async () => {
    const { kiln, forge } = createTestKiln({ preview: false });
    let prs = 0;
    let checks = 0;
    const open = forge.openPullRequest.bind(forge);
    const check = forge.checks.bind(forge);
    forge.openPullRequest = (input) => ((prs += 1), open(input));
    forge.checks = (repo, ref) => ((checks += 1), check(repo, ref));
    const d = await kiln.tasks.dispatch("webapp", { prompt: "Can you check the signoz mcp [no-change]", by: "po@acme.test" });
    const wi = await waitFor(kiln, d.taskId, ["handed_off"]);
    expect(wi.pr).toBeUndefined();
    expect(prs).toBe(0);
    expect(checks).toBe(0);
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    expect(gate).toMatchObject({ kind: "merge", title: expect.stringMatching(/^Confirm/) });
    expect(gate.question).toContain("nothing in the code needs to change");
    await kiln.gates.decide(gate.id, { decision: "approve", by: "po@acme.test", via: "test" });
    await waitFor(kiln, wi.id, ["complete"]);
  });

  it("only a gate's assignees decide it unless overridden; a stranger's message does not answer a question", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const d = await kiln.tasks.dispatch("webapp", { prompt: "Fix typo in nav", mode: "plan", by: "po@acme.test" });
    const wi = await waitFor(kiln, d.taskId, ["awaiting_spec"]);
    const gate = kiln.gates.list({ workItemId: wi.id, state: "open" })[0]!;
    expect(gate.assignees).toContain("po@acme.test");
    expect(kiln.gates.mayDecide(gate, "mallory@acme.test")).toBe(false);
    await expect(kiln.gates.decide(gate.id, { decision: "approve", by: "mallory@acme.test", via: "web" })).rejects.toMatchObject({ code: "not_authorized" });
    expect(kiln.gates.get(gate.id)!.state).toBe("open");
    expect((await kiln.gates.decide(gate.id, { decision: "reject", answer: "no", by: "admin@acme.test", via: "web", override: true })).state).toBe("rejected");

    // Kiln's own timer still expires an assigned gate.
    const timed = await kiln.gates.open({ workItem: kiln.workflow.get(wi.id)!, kind: "custom", name: "t", title: "Timed", command: "noop", assignees: ["po@acme.test"] });
    kiln.store.put("gates", { ...kiln.gates.get(timed.id)!, expireAt: new Date(0).toISOString(), expireAction: "approve" });
    await kiln.gates.tick();
    expect(kiln.gates.get(timed.id)).toMatchObject({ state: "approved", decidedBy: "kiln:expiry" });

    const q = await kiln.gates.open({ workItem: kiln.workflow.get(wi.id)!, kind: "question", name: "q", title: "Which page?", assignees: ["po@acme.test"] });
    await kiln.workflow.message(wi.id, { by: "mallory@acme.test", text: "the admin page" });
    expect(kiln.gates.get(q.id)!.state).toBe("open");
    await kiln.workflow.message(wi.id, { by: "po@acme.test", text: "the nav" });
    expect(kiln.gates.get(q.id)).toMatchObject({ state: "answered", answer: "the nav" });
  });

  it("plan mode always stops for an approved plan first", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const d = await kiln.tasks.dispatch("webapp", { prompt: "Fix typo in nav", mode: "plan", by: "po@acme.test" });
    await waitFor(kiln, d.taskId, ["awaiting_spec"]);
    expect(kiln.gates.list({ workItemId: d.taskId, state: "open" })[0]!.kind).toBe("spec");

    const noSpec = sampleTree();
    delete noSpec["agents/spec/agent.md"];
    const second = createTestKiln({ preview: false, tree: noSpec }).kiln;
    const d2 = await second.tasks.dispatch("webapp", { prompt: "Rework the cart", mode: "plan", by: "po@acme.test" });
    await waitFor(second, d2.taskId, ["awaiting_spec"]);
    const gate = second.gates.list({ workItemId: d2.taskId, state: "open" })[0]!;
    expect(gate.title).toMatch(/^Approve the plan/);
    const planRun = second.runs.get(gate.runId!)!;
    expect(planRun).toMatchObject({ mode: "plan" });
    expect(planRun.startState.instructions).toContain("## Plan mode");
  });

  it("runs a factory blueprint: stages, edges and staffing", async () => {
    const tree = sampleTree({
      "factory.yaml": sampleTree()["factory.yaml"]!.replace(
        "budgets:",
        "blueprint:\n  entry: draft\n  stages:\n    draft: { prompt: Write the change., outputs: The branch. }\n    check: { prompt: Review the change. }\n  edges:\n    to-check: { from: draft, to: check, when: the change is written }\n  staffing: { foreman: foreman, draft: implement, check: review }\nbudgets:",
      ),
    });
    const { kiln } = createTestKiln({ tree, preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Add a footer link", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.pr).toBeDefined();
    expect(
      kiln.runs
        .list({ workItemId: wi.id })
        .map((r) => `${r.agent}:${r.stage}`)
        .sort(),
    ).toEqual(["implement:draft", "review:check"]);
  });
});

describe("foreman updates", () => {
  it("posts one update per finished stage with the outcome and the next stage", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Add a footer link", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const updates = done.conversation.filter((m) => m.role === "foreman" && / done[:.]/.test(m.text)).map((m) => m.text);
    expect(updates[0]).toBe("Triage done. Next: Implement.");
    expect(updates).toContain("Implement done. Next: Verify.");
    expect(new Set(updates).size).toBe(updates.length);
  });
});

describe("inbox and definition changes", () => {
  it("lists items per person with read and resolved state, and clears answered ones", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Team invites",
      body: "- Admins invite by email\n- Invites expire\n- Large redesign",
      source: { provider: "api" },
      requester: "po@acme.test",
    });
    await kiln.workflow.advance(wi.id);
    const mine = kiln.inbox.list({ user: "po@acme.test" });
    const item = mine.items.find((i) => i.taskId === wi.id)!;
    expect(item).toMatchObject({ kind: "spec_review", isRead: false, stage: "SPEC" });
    expect(kiln.inbox.list({ user: "someone@acme.test" }).items).toHaveLength(0);
    expect(kiln.inbox.list({ user: "someone@acme.test", scope: "team" }).items.length).toBeGreaterThan(0);
    expect(kiln.inbox.markRead("po@acme.test", [item.id, "nope"])).toEqual([
      { id: item.id, ok: true },
      { id: "nope", ok: false },
    ]);
    expect(kiln.inbox.list({ user: "po@acme.test", read: false }).items.find((i) => i.id === item.id)).toBeUndefined();
    kiln.inbox.resolve("po@acme.test", [item.id]);
    expect(kiln.inbox.list({ user: "po@acme.test" }).items.find((i) => i.id === item.id)).toBeUndefined();
    kiln.inbox.undoResolve("po@acme.test", [item.id]);
    expect(kiln.inbox.list({ user: "po@acme.test" }).items.find((i) => i.id === item.id)).toBeDefined();
    await kiln.gates.decide(item.gateId!, { decision: "approve", by: "po@acme.test", via: "test" });
    expect(kiln.inbox.list({ user: "po@acme.test" }).items.find((i) => i.id === item.id)).toBeUndefined();
  });

  it("agents propose definition changes; people approve and merge or request changes", async () => {
    const { kiln } = createTestKiln();
    expect(() =>
      kiln.definitionChanges.propose({ factory: "webapp", title: "bad", files: { "agents/x/agent.md": "---\nagentType: NOPE\n---\n" }, by: "agent:foreman" }),
    ).toThrow(/invalid/);
    const ch = kiln.definitionChanges.propose({
      factory: "webapp",
      title: "Add docs agent",
      files: { "agents/docs/agent.md": "---\nagentType: CUSTOM\n---\nWrite docs.\n" },
      by: "agent:foreman",
    });
    expect(ch.diff.added).toEqual(["agent/docs"]);
    const item = kiln.inbox.list({ user: "admin@acme.test" }).items.find((i) => i.changeId === ch.id)!;
    expect(item).toMatchObject({ kind: "spec_review", actions: ["approve_and_merge", "request_changes", "comment"] });
    await expect(kiln.definitionChanges.approve(ch.id, "agent:foreman")).rejects.toThrow(/agents cannot approve/);
    const merged = await kiln.definitionChanges.approve(ch.id, "lead@acme.test");
    expect(merged.state).toBe("merged");
    expect(kiln.defs.current("webapp").agents.docs).toBeDefined();
    const second = kiln.definitionChanges.propose({
      factory: "webapp",
      title: "Tweak",
      files: { "agents/docs/agent.md": "---\nagentType: CUSTOM\n---\nWrite better docs.\n" },
      by: "agent:foreman",
    });
    const rc = await kiln.definitionChanges.requestChanges(second.id, "lead@acme.test", "Name the docs folder");
    expect(rc).toMatchObject({ state: "changes_requested", comments: [{ text: "Name the docs folder" }] });
  });
});

describe("definition editing", () => {
  it("edits agents, settings and files on a managed factory and refuses unsafe changes", async () => {
    const { kiln } = createTestKiln();
    const r = await kiln.editor.upsertAgent(
      "webapp",
      "docs",
      {
        prompt: "Write docs.",
        description: "Docs",
        model: "claude-haiku-5-5",
        workerHost: "farm",
        idleTimeoutMinutes: 15,
        networkPolicy: { allowedHosts: ["docs.acme.test"] },
      },
      "lead",
    );
    expect(r.ok && r.mode).toBe("applied");
    expect(kiln.defs.current("webapp").agents.docs).toMatchObject({
      workerHost: "farm",
      idleTimeoutMinutes: 15,
      harness: { type: "claude-code", model: "claude-haiku-5-5" },
      networkPolicy: { allowedHosts: ["docs.acme.test"] },
    });
    await kiln.editor.upsertAgent("webapp", "docs", { description: null, workerHost: null }, "lead");
    expect(kiln.defs.current("webapp").agents.docs!.workerHost).toBeUndefined();
    await expect(kiln.editor.deleteAgent("webapp", "foreman", "lead")).rejects.toThrow(/foreman cannot be deleted/);
    await expect(kiln.editor.upsertAgent("webapp", "bad", { prompt: "x", runner: "missing" }, "lead")).rejects.toThrow(/runner missing/);
    await kiln.editor.updateSettings(
      "webapp",
      { alias: "Web App", description: "The storefront", credentialStrategy: "CREATOR", addRepositories: [{ owner: "acme", name: "ui", deferred: true }] },
      "lead",
    );
    const f = kiln.defs.current("webapp").factory;
    expect(f).toMatchObject({ alias: "Web App", description: "The storefront", credentialStrategy: "CREATOR" });
    expect(f.repositories.map((x) => `${x.owner}/${x.name}`)).toEqual(["acme/web", "acme/ui"]);
    expect(kiln.defs.current("webapp").agents.implement!.credentialStrategy).toBe("CREATOR");
    await kiln.editor.updateSelfImprovement("webapp", { failedRunThreshold: 5, reviewers: { type: "none" }, scorers: { criteria: false } }, "lead");
    expect(kiln.improvement.settings("webapp")).toMatchObject({
      failedRunThreshold: 5,
      reviewers: { type: "none" },
      scorers: [{ slug: "criteria", selfImprovement: false }],
    });
    const w = await kiln.editor.write("webapp", { "skills/house-style/SKILL.md": null }, { message: "drop skill", by: "lead" });
    expect(w.ok).toBe(true);
    expect(kiln.defs.current("webapp").parsed.skills["house-style"]).toBeUndefined();
  });

  it("opens a pull request on the config repo for repo-backed factories, and migrates managed ones", async () => {
    const { kiln, forge } = createTestKiln();
    forge.createRepo({ owner: "acme", name: "web-config" }, sampleTree({}, "Config", "configured", "acme/web"));
    const c = await kiln.defs.connectRepo({ owner: "acme", name: "web-config" }, "lead");
    expect(c.ok).toBe(true);
    const r = await kiln.editor.upsertAgent("configured", "docs", { prompt: "Write docs." }, "lead");
    expect(r.ok && r.mode).toBe("pull_request");
    expect(forge.pulls.at(-1)).toMatchObject({ repo: "acme/web-config", labels: ["kiln:definition"] });
    expect(kiln.defs.current("configured").agents.docs).toBeUndefined();

    forge.createRepo({ owner: "acme", name: "webapp-defs" }, { "README.md": "defs\n" });
    const m = await kiln.editor.migrateToRepo("webapp", { owner: "acme", name: "webapp-defs" }, "lead");
    expect(m.prUrl).toContain("acme/webapp-defs");
    expect(await kiln.editor.completeMigration("webapp")).toBe(false);
    const pr = forge.pulls.find((p) => p.url === m.prUrl)!;
    await forge.merge({ owner: "acme", name: "webapp-defs" }, pr.number, "lead");
    expect(await kiln.editor.completeMigration("webapp")).toBe(true);
    expect(kiln.defs.require("webapp").definitionRepo).toMatchObject({ owner: "acme", name: "webapp-defs" });
  });
});

describe("factory wizard", () => {
  it("creates a simple factory by default: one working agent, every request a session", async () => {
    const { kiln } = createTestKiln({ preview: false });
    await kiln.wizard.create({ name: "Simple Shop", repos: [{ owner: "acme", name: "web" }] }, "lead@acme.test");
    const resolved = kiln.defs.current("simple-shop");
    expect(resolved.factory.flow).toBe("simple");
    expect(Object.keys(resolved.agents).sort()).toEqual(["foreman", "implement"]);
    const wi = await kiln.workflow.create({ factory: "simple-shop", title: "Fix the footer typo", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    expect(kiln.workflow.isSession(wi)).toBe(true);
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off", "blocked"]);
    expect(done.state).toBe("handed_off");
    expect(kiln.runs.list({ workItemId: wi.id }).map((r) => [r.agent, r.stage])).toEqual([["implement", "session"]]);
    expect(kiln.gates.list({ workItemId: wi.id, state: "open" }).filter((g) => g.kind === "spec" || g.kind === "preview")).toEqual([]);
  });

  it("creates a full factory: agents, skills, scorers, automations; and refuses alias clashes", async () => {
    const { kiln } = createTestKiln();
    const r = await kiln.wizard.create(
      {
        name: "Shop Front",
        repos: [{ owner: "acme", name: "web" }],
        communications: { slack: true },
        tracker: { type: "linear" },
        costPreset: "efficient",
        flow: "advanced",
        agents: { review: false },
        automationTemplates: ["autofix-ci-failures", "linear-duplicate-check", "auto-review-prs"],
      },
      "lead@acme.test",
    );
    expect(r.factory?.id).toBe("shop-front");
    const resolved = kiln.defs.current("shop-front");
    expect(Object.keys(resolved.agents).sort()).toEqual(["foreman", "implement", "spec", "triage"]);
    expect(resolved.agents.triage!.harness.model).toBe("claude-haiku-5-5");
    expect(resolved.agents.foreman!.instructions).toContain("factory:shop-front");
    expect(Object.keys(resolved.parsed.skills).sort()).toEqual(["code-review", "github", "linear", "slack", "ui-verification"]);
    expect(Object.keys(resolved.parsed.scorers).sort()).toEqual([
      "code-quality",
      "efficiency",
      "procedure-compliance",
      "task-compliance",
      "task-correctness",
      "verbosity",
    ]);
    expect(resolved.parsed.scorers["task-compliance"]!.frontmatter.agents).not.toContain("review");
    expect(resolved.automations["auto-review-prs"]!.agent).toBe("foreman");
    // No pinned image: the server's runner image (which carries the harness CLIs) applies (#13).
    expect(resolved.parsed.runners.default!.image).toBeUndefined();
    expect(Object.keys(resolved.automations)).toEqual(
      expect.arrayContaining(["github-issue-labeled", "linear-agent-sessions", "slack-app-mentions", "autofix-ci-failures", "linear-duplicate-check"]),
    );
    await expect(kiln.wizard.create({ name: "Other", alias: "Shop-Front", repos: [{ owner: "acme", name: "web" }] }, "x")).rejects.toThrow(/already used/);
    await expect(kiln.wizard.create({ name: "Other", alias: "shop front", repos: [{ owner: "acme", name: "web" }] }, "x")).rejects.toThrow(/already exists/);
    await expect(
      kiln.wizard.create({ name: "J", repos: [{ owner: "acme", name: "web" }], automationTemplates: ["linear-duplicate-check"] }, "x"),
    ).rejects.toThrow(/needs linear/);
  });
});

describe("metrics, scorers and benchmarks", () => {
  it("reports PR metrics, costs and pull requests after a merge", async () => {
    const { kiln, forge } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix typo", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    const pr = kiln.workflow.get(wi.id)!.pr!;
    await forge.merge({ owner: "acme", name: "web" }, pr.number, "alice");
    await kiln.workflow.onPullRequestMerged(pr.repo, pr.number, "alice");
    const m = kiln.factoryMetrics.metrics("webapp", { groupByPeriod: "day" });
    expect(m).toMatchObject({ prCount: 1, mergedPrCount: 1, autonomy: 1, autonomyFunnel: { mergedWithoutHumanCodeChange: 1 } });
    expect(m.prLatency.kickoffToMerge.measuredPrCount).toBe(1);
    expect(m.deltas.mergedPrCount).toMatchObject({ previous: 0, change: 1 });
    expect(m.series!.length).toBeGreaterThanOrEqual(30);
    expect(kiln.factoryMetrics.costPerPr("webapp", {}).prCount).toBe(1);
    expect(kiln.factoryMetrics.costBreakdown("webapp", "agent", {}).groups.map((g) => g.key)).toContain("implement");
    expect(kiln.factoryMetrics.costBySize("webapp", {}).buckets.find((b) => b.bucket === "S")!.prCount).toBe(1);
    expect(kiln.factoryMetrics.runBreakdown("webapp", "status", {}).groups[0]).toMatchObject({ key: "SUCCEEDED" });
    const prs = kiln.factoryMetrics.pullRequests("webapp", { state: ["merged"] }).pullRequests;
    expect(prs[0]).toMatchObject({ number: pr.number, state: "merged", humanCodeChange: false });
    expect(prs[0]!.additions).toBeGreaterThan(0);
  });

  it("splits cost into platform (judging, improver and benchmark runs) and inference", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix typo", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    const runs = kiln.store.list<Run>(C.runs, (r) => r.workItemId === wi.id);
    for (const r of runs) kiln.store.put(C.runs, { ...r, costUsd: 1 });
    const scored = runs[0]!;
    const now = kiln.clock.now().toISOString();
    const score = { runId: scored.id, factory: "webapp", agent: scored.agent, scorer: "s", label: "pass", score: 1, passed: true, judge: "fake", definitionSha: "x", selfImprovement: false, reviewed: false, createdAt: now };
    kiln.store.put(C.scores, { ...score, id: "score_a", costUsd: 0.5 });
    kiln.store.put(C.scores, { ...score, id: "score_b", costUsd: 0.25 });
    kiln.store.put(C.runs, { ...scored, id: "run_improver", kind: "improver", agent: "improver", workItemId: undefined, rootRunId: undefined, costUsd: 2 });

    const perPr = kiln.factoryMetrics.costPerPr("webapp", {});
    expect(perPr.dollars).toEqual({ compute: 0, platform: 0.75, inference: runs.length, total: runs.length + 0.75 });
    expect(kiln.factoryMetrics.topPrs("webapp", {}).prs[0]!.dollars.platform).toBe(0.75);
    const byAgent = kiln.factoryMetrics.costBreakdown("webapp", "agent", {}).groups;
    expect(byAgent.find((g) => g.key === "improver")!.dollars).toEqual({ compute: 0, platform: 2, inference: 0, total: 2 });
    expect(byAgent.find((g) => g.key === scored.agent)!.dollars.platform).toBe(0.75);
  });

  it("scorer CRUD, manual dispatch, results and metrics", async () => {
    const { kiln } = createTestKiln();
    const run = await kiln.runs.execute({
      factory: "webapp",
      sha: kiln.defs.require("webapp").appliedSha!,
      agent: "implement",
      prompt: "Add a footer",
      push: false,
    });
    await kiln.scorers.create(
      "webapp",
      {
        name: "Docs Quality",
        scoringPrompt: "Are the docs clear?",
        classifications: [
          { value: "meets", score: 1 },
          { value: "misses", score: 0 },
        ],
        threshold: 1,
        scopeMode: "selected_agents",
        agents: [{ name: "implement", includeDescendants: true }],
        model: "claude-haiku-5-5",
      },
      "lead",
    );
    expect(kiln.scorers.get("webapp", "docs-quality")).toMatchObject({ name: "Docs Quality", version: 1, resultCount: 0 });
    const d = await kiln.scorers.dispatch("webapp", [run.id], ["docs-quality"], "lead");
    expect(d).toEqual([expect.objectContaining({ status: "dispatched" })]);
    const again = await kiln.scorers.dispatch("webapp", [run.id], ["docs-quality"], "lead");
    expect(again[0]!.status).toBe("dispatched");
    expect(kiln.scorers.results("webapp", "docs-quality", { includeReasons: true }).results).toHaveLength(1);
    expect(kiln.scorers.metrics("webapp", "docs-quality", { includeCost: true })).toMatchObject({ passCount: 1, failCount: 0, passRate: 1, totalCostUsd: 0 });
    await kiln.scorers.update("webapp", "docs-quality", { threshold: 0.5 }, "lead");
    expect(kiln.scorers.get("webapp", "docs-quality")).toMatchObject({ passingScore: 0.5, version: 2 });
    expect(kiln.scorers.runScores(run.id).map((s) => s.triggerSource)).toContain("manual");
    const removed = await kiln.scorers.remove("webapp", "docs-quality", "lead");
    expect(removed.deletedScores).toBe(1);
  });

  it("benchmark suites, tasks and runs with recommendations", async () => {
    const { kiln, forge } = createTestKiln();
    const sha = forge.branchSha({ owner: "acme", name: "web" }, "main")!;
    await kiln.benchmarkAdmin.createSuite(
      "webapp",
      {
        name: "core",
        agent: "implement",
        configurations: [
          { name: "sonnet", agents: [{ agent: "implement", model: "claude-sonnet-5-5" }] },
          { name: "haiku", agents: [{ agent: "implement", model: "claude-haiku-5-5" }] },
        ],
        firstTask: {
          title: "Footer link",
          prompt: "Add a footer link",
          successCriteria: ["The footer has a link"],
          startingRepoRefs: [`github.com:acme/web@${sha}`],
        },
      },
      "lead",
    );
    const again = await kiln.benchmarkAdmin.createTask(
      "webapp",
      "core",
      {
        slug: "footer-link",
        title: "Footer link",
        prompt: "Add a footer link",
        successCriteria: ["The footer has a link"],
        startingRepoRefs: [`github.com:acme/web@${sha}`],
      },
      "lead",
    );
    expect(again.created).toBe(false);
    const run = await kiln.benchmarkAdmin.start("webapp", "core", { repetitions: 2 }, "lead", { wait: true });
    expect(kiln.benchmarkAdmin.run(run.id).state).toBe("completed");
    expect(kiln.benchmarkAdmin.trials(run.id)).toHaveLength(4);
    const res = kiln.benchmarkAdmin.results(run.id);
    expect(res.coverage).toBe(1);
    expect(res.recommendation).toMatchObject({ lowestCost: "haiku" });
    expect(res.chart.points).toHaveLength(2);
    expect(res.narrative.availability).toBe("available");
    const trial = kiln.benchmarkAdmin.trials(run.id)[0]!;
    expect(kiln.runs.get(trial.agentRunId!)).toMatchObject({ kind: "benchmark", source: "BENCHMARK_TRIAL", metadata: { benchmarkRun: run.id } });
    expect(kiln.runs.get(trial.agentRunId!)!.startState.prompt).toContain("The footer has a link");
  });

  it("runs trials in parallel up to the run's concurrency", async () => {
    const { kiln, forge } = createTestKiln();
    const sha = forge.branchSha({ owner: "acme", name: "web" }, "main")!;
    await kiln.benchmarkAdmin.createSuite(
      "webapp",
      {
        name: "wide",
        agent: "implement",
        configurations: [{ name: "a" }, { name: "b" }],
        firstTask: { title: "One", prompt: "Add a footer link", successCriteria: ["ok"], startingRepoRefs: [`github.com:acme/web@${sha}`] },
      },
      "lead",
    );
    let active = 0;
    let peak = 0;
    const execute = kiln.runs.execute.bind(kiln.runs);
    kiln.runs.execute = async (input) => {
      peak = Math.max(peak, ++active);
      try {
        await new Promise((r) => setTimeout(r, 20));
        return await execute(input);
      } finally {
        active--;
      }
    };
    await expect(kiln.benchmarkAdmin.start("webapp", "wide", { repetitions: 2, concurrency: 17 }, "lead")).rejects.toThrow(/concurrency/);
    const run = await kiln.benchmarkAdmin.start("webapp", "wide", { repetitions: 2, concurrency: 3 }, "lead", { wait: true });
    expect(kiln.benchmarkAdmin.run(run.id)).toMatchObject({ state: "completed", concurrency: 3 });
    expect(kiln.benchmarkAdmin.trials(run.id).every((t) => t.state === "succeeded")).toBe(true);
    expect(peak).toBe(3);
    peak = 0;
    await kiln.benchmarkAdmin.start("webapp", "wide", { repetitions: 2 }, "lead", { wait: true });
    expect(peak).toBe(1);
  });

  it("judge-only success criteria never reach the agent", async () => {
    const { kiln, forge } = createTestKiln();
    const sha = forge.branchSha({ owner: "acme", name: "web" }, "main")!;
    await kiln.benchmarkAdmin.createSuite(
      "webapp",
      {
        name: "backtest",
        agent: "implement",
        firstTask: {
          title: "Old ticket",
          prompt: "Renewal stalls without an error",
          successCriteria: ["Root cause: empty(0) turns 0 into null in setRelativeAmount.jexl"],
          criteriaVisibility: "judge",
          startingRepoRefs: [`github.com:acme/web@${sha}`],
        },
      },
      "lead",
    );
    expect(kiln.benchmarkAdmin.suite("webapp", "backtest").taskDetails["old-ticket"]).toMatchObject({ criteriaVisibility: "judge" });
    const run = await kiln.benchmarkAdmin.start("webapp", "backtest", { repetitions: 1 }, "lead", { wait: true });
    const trial = kiln.benchmarkAdmin.trials(run.id)[0]!;
    const prompt = kiln.runs.get(trial.agentRunId!)!.startState.prompt;
    expect(prompt).toContain("Renewal stalls without an error");
    expect(prompt).not.toContain("setRelativeAmount");
    const viaCli = await kiln.benchmarks.run("webapp", "backtest");
    expect(kiln.runs.get(viaCli.results[0]!.runId)!.startState.prompt).not.toContain("setRelativeAmount");
  });
});

describe("factory files: schemas and validation", () => {
  it("reports diagnostics with lines and what is resolved on apply", () => {
    const ok = validateFiles(Object.entries(sampleTree()).map(([path, content]) => ({ path, content })));
    expect(ok.ok).toBe(true);
    expect(ok.deferredResolutions).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: "model", value: "claude-sonnet-5-5" }), expect.objectContaining({ kind: "alias" })]),
    );
    const bad = validateFiles([
      ...Object.entries(sampleTree()).map(([path, content]) => ({ path, content })),
      { path: "agents/x/agent.md", content: "---\nagentType: NOPE\n---\n" },
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.diagnostics.find((d) => d.severity === "error")).toMatchObject({ path: "agents/x/agent.md", line: 2 });
    expect(() => validateFiles(Array.from({ length: 257 }, (_, i) => ({ path: `f${i}`, content: "" })))).toThrow(/at most 256/);
  });
});

describe("computer use", () => {
  it("gives Claude Code agents a recorded browser unless the agent turns it off, and attaches what it saves to the pull request", async () => {
    const seen: Record<string, { servers: string[]; args: string[]; instructions: string }> = {};
    const harness = new FakeHarness(async (ctx) => {
      const browser = ctx.opts.mcpServers?.find((s) => s.name === "browser");
      seen[ctx.opts.env?.KILN_AGENT_TYPE ?? "?"] = {
        servers: (ctx.opts.mcpServers ?? []).map((s) => s.name),
        args: browser && "command" in browser ? (browser.args ?? []) : [],
        instructions: ctx.opts.instructions,
      };
      if (ctx.opts.env?.KILN_AGENT_TYPE === "VERIFY")
        await ctx.opts.sandbox.writeBytes(`${ctx.opts.cwd ? `${ctx.opts.cwd}/` : ""}.kiln/artifacts/browser/checkout.png`, new Uint8Array([137, 80, 78, 71]));
      return fakeAgentScript(ctx);
    });
    const tree = sampleTree({ "agents/review/agent.md": "---\nagentType: REVIEW\ncomputerUse: false\n---\nReview adversarially.\n" });
    const { kiln, forge } = createTestKiln({ harness: () => harness, tree, preview: false, browserMcp: { command: "playwright-mcp" } });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Fix the checkout button",
      body: "It is misaligned",
      source: { provider: "api" },
      requester: "po@acme.test",
    });
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["handed_off"]);
    expect(seen.VERIFY!.servers).toContain("browser");
    expect(seen.VERIFY!.args).toEqual(expect.arrayContaining(["--browser", "chromium", "--headless", "--caps=devtools,vision", "--output-dir", ".kiln/artifacts/browser"]));
    expect(seen.VERIFY!.instructions).toContain("browser_start_video");
    expect(seen.REVIEW!.servers).not.toContain("browser");
    const pr = (await forge.listPullRequests({ owner: "acme", name: "web" }, { state: "all" }))[0]!;
    expect(pr.body).toContain("## Evidence");
    // The screenshot is shown inline, from the evidence branch of the repository.
    expect(pr.body).toMatch(/!\[checkout\.png\]\(https:\/\/forge\.test\/acme\/web\/blob\/kiln\/evidence\/.*checkout\.png\?raw=true\)/);
  });
});

describe("pull request description and attribution", () => {
  const attribution = (forge: FakeForge, number: number) => forge.comments.filter((c) => c.number === number && c.body.includes("<!-- kiln:attribution -->"));

  it("opens the pull request with the implement agent's title and description, then evidence and tracking, and one attribution comment", async () => {
    const { kiln, forge } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Fix the checkout button",
      body: "It is misaligned",
      source: { provider: "api" },
      requester: "po@acme.test",
      trackerKey: "WEB-7",
    });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const pr = (await forge.getPullRequest({ owner: "acme", name: "web" }, done.pr!.number))!;
    expect(pr.title).toMatch(/^feat: /);
    expect(pr.body).toMatch(/^## Why\n/);
    expect(pr.body).toContain("## What");
    expect(pr.body).toContain("## Verification");
    expect(pr.body).not.toContain("It is misaligned");
    expect(pr.body).toMatch(/Work item: http\S+\/runs\/wi_/);
    expect(pr.body).toContain("Tracker: WEB-7");
    expect(pr.body).not.toContain("A person reviews and merges");
    expect(pr.labels).toContain("factory:webapp");

    const comments = attribution(forge, pr.number);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("`webapp`");
    expect(comments[0]!.body).toContain(kiln.link(`/runs/${wi.id}`));
    expect(comments[0]!.body).toContain("Mention @kiln-factory on this PR to send it follow-up work.");
    await kiln.integrations.attribute({ workItemId: wi.id, repo: pr.repo, number: pr.number });
    expect(attribution(forge, pr.number)).toHaveLength(1);
  });

  it("keeps the request-based description when the agent reports none", async () => {
    const harness = new FakeHarness(async (ctx) => {
      const out = await fakeAgentScript(ctx);
      if (ctx.opts.env?.KILN_AGENT_TYPE === "IMPLEMENT") {
        const path = `${ctx.opts.cwd ? `${ctx.opts.cwd}/` : ""}.kiln/result.json`;
        const { pr: _pr, ...rest } = JSON.parse((await ctx.opts.sandbox.readFile(path))!) as Record<string, unknown>;
        await ctx.opts.sandbox.writeFile(path, JSON.stringify(rest));
      }
      return out;
    });
    const { kiln, forge } = createTestKiln({ harness: () => harness, preview: false });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Fix the checkout button",
      body: "It is misaligned",
      source: { provider: "api" },
      requester: "po@acme.test",
    });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    const pr = (await forge.getPullRequest({ owner: "acme", name: "web" }, done.pr!.number))!;
    expect(pr.title).toBe("Fix the checkout button");
    expect(pr.body).toContain("It is misaligned");
    expect(pr.body).toMatch(/Work item: http\S+\/runs\/wi_/);
    expect(attribution(forge, pr.number)).toHaveLength(1);
  });
});

describe("forge credentials for sandboxes", () => {
  it("clones with the forge's repo-scoped token, and keeps it out of the run's output", async () => {
    const harness = new FakeHarness(async (ctx) => {
      ctx.emit({ type: "message", text: "cloned with ghs_scoped_secret_token" });
      return { summary: "done ghs_scoped_secret_token" };
    });
    const { kiln, forge } = createTestKiln({ harness: () => harness });
    const seen: (string | undefined)[] = [];
    const f = forge as unknown as { cloneUrl: (repo: unknown, token?: string) => string; sandboxToken?: (repo: unknown) => Promise<string> };
    const clone = f.cloneUrl.bind(forge);
    f.cloneUrl = (repo, token) => (seen.push(token), clone(repo, token));
    f.sandboxToken = async () => "ghs_scoped_secret_token";
    const run = await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "implement", prompt: "build", push: false });
    expect(seen).toContain("ghs_scoped_secret_token");
    expect(run.summary).not.toContain("ghs_scoped_secret_token");
    expect(JSON.stringify(kiln.runs.events(run.id))).not.toContain("ghs_scoped_secret_token");
  });
});

describe("forge access for the agent's CLI tools", () => {
  it("passes the forge's read-only env to the harness and its API hosts to the sandbox's egress", async () => {
    const sandboxes = new FakeSandboxProvider();
    const specs: SandboxSpec[] = [];
    const create = sandboxes.create.bind(sandboxes);
    sandboxes.create = (spec) => (specs.push(spec), create(spec));
    const harness = new FakeHarness(async () => ({ summary: "done" }));
    const { kiln, forge } = createTestKiln({ harness: () => harness, sandboxes: { docker: sandboxes } });
    const f = forge as unknown as { agentAccess?: (repos: unknown[]) => Promise<{ env: Record<string, string>; hosts: string[] }> };
    f.agentAccess = async () => ({ env: { GH_HOST: "octocorp.ghe.com", GH_TOKEN: "ghs_read_only" }, hosts: ["api.octocorp.ghe.com"] });
    await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "implement", prompt: "build", push: false });
    expect(harness.started[0]!.env).toMatchObject({ GH_HOST: "octocorp.ghe.com", GH_TOKEN: "ghs_read_only" });
    expect(specs[0]!.runner.egress).toContain("api.octocorp.ghe.com");
  });

  it("runs without it when the forge cannot give it", async () => {
    const harness = new FakeHarness(async () => ({ summary: "done" }));
    const { kiln, forge } = createTestKiln({ harness: () => harness });
    (forge as unknown as { agentAccess?: () => Promise<never> }).agentAccess = async () => {
      throw new Error("no installation");
    };
    const run = await kiln.runs.execute({ factory: "webapp", sha: kiln.defs.require("webapp").appliedSha!, agent: "implement", prompt: "build", push: false });
    expect(run.status).toBe("succeeded");
    expect(harness.started[0]!.env?.GH_TOKEN).toBeUndefined();
  });
});

describe("multi-repository factories", () => {
  const twoRepos = () => {
    const tree = sampleTree();
    tree["factory.yaml"] = tree["factory.yaml"]!.replace(
      "  - { owner: acme, name: web }\n",
      "  - { owner: acme, name: web, description: Customer web app (Next.js) }\n  - { owner: acme, name: api, description: Invoices and billing API }\n",
    );
    return tree;
  };
  const pickApi: FakeRule = (r) => (r.decision === "repository" ? { repository: { "acme/web": 0.1, "acme/api": 0.9 } } : undefined);

  it("triage picks the repository and every later stage works in it", async () => {
    const decide = new FakeProvider([pickApi, heuristicRule]);
    const forge = new FakeForge();
    forge.createRepo({ owner: "acme", name: "api" }, { "README.md": "# api\n", "package.json": '{ "name": "api" }\n' });
    const { kiln } = createTestKiln({ tree: twoRepos(), forge, decide: { primary: decide }, preview: false });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Fix rounding in invoice totals",
      body: "",
      source: { provider: "api" },
      requester: "a@acme.test",
    });
    await kiln.workflow.advance(wi.id);
    const done = kiln.workflow.get(wi.id)!;
    expect(done.repo).toBe("acme/api");
    expect(done.pr?.repo).toBe("acme/api");
    const question = decide.calls.find((c) => c.decision === "repository")!;
    expect(question.questions.repository).toEqual({ type: "choice", options: ["acme/web", "acme/api"] });
    expect(JSON.stringify(question.state)).toContain("Invoices and billing API");
    const build = kiln.runs.list({ workItemId: wi.id }).find((r) => r.agent === "implement")!;
    expect(build.startState.repos.map((r) => r.name)).toEqual(["api"]);
  });

  it("keeps the first repository when the choice is unclear, and never asks with one repository", async () => {
    const unsure: FakeRule = (r) => (r.decision === "repository" ? { repository: { "acme/web": 0.5, "acme/api": 0.5 } } : undefined);
    const forge = new FakeForge();
    forge.createRepo({ owner: "acme", name: "api" });
    const { kiln } = createTestKiln({ tree: twoRepos(), forge, decide: { primary: new FakeProvider([unsure, heuristicRule]) }, preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Tidy up", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.advance(wi.id);
    expect(kiln.workflow.get(wi.id)!.repo).toBe("acme/web");

    const single = new FakeProvider([heuristicRule]);
    const one = createTestKiln({ decide: { primary: single }, preview: false }).kiln;
    const item = await one.workflow.create({ factory: "webapp", title: "Fix typo", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await one.workflow.advance(item.id);
    expect(single.calls.some((c) => c.decision === "repository")).toBe(false);
    expect(one.workflow.get(item.id)!.repo).toBeUndefined();
  });
});

describe("change sets (ADR-020)", () => {
  const threeRepos = (changeSets = true) => {
    const tree = sampleTree();
    tree["factory.yaml"] = tree["factory.yaml"]!.replace(
      "  - { owner: acme, name: web }\n",
      "  - { owner: acme, name: web, description: Customer site }\n  - { owner: acme, name: api, description: API for all frontends }\n  - { owner: acme, name: admin, description: Super admin }\n",
    ) + (changeSets ? "change_sets: true\n" : "");
    return tree;
  };
  const setup = (rule: FakeRule, changeSets = true) => {
    const forge = new FakeForge();
    forge.createRepo({ owner: "acme", name: "api" }, { "README.md": "# api\n" });
    forge.createRepo({ owner: "acme", name: "admin" }, { "README.md": "# admin\n" });
    const decide = new FakeProvider([rule, heuristicRule]);
    return { ...createTestKiln({ tree: threeRepos(changeSets), forge, decide: { primary: decide }, preview: false }), decide };
  };
  const apiAndWeb: FakeRule = (r) => (r.decision === "repositories" ? { changes_acme_web: 0.9, changes_acme_api: 0.95, changes_acme_admin: 0.1 } : undefined);

  it("opens one linked pull request per changed repository and completes when every one is merged", async () => {
    const { kiln, forge } = setup(apiAndWeb);
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Featured products", body: "Sellers mark a product featured; customers see a badge.", source: { provider: "api" }, requester: "po@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.repos).toEqual([
      { repo: "acme/web", role: "changed" },
      { repo: "acme/api", role: "changed" },
      { repo: "acme/admin", role: "context" },
    ]);
    expect(done.prs!.map((p) => p.repo)).toEqual(["acme/web", "acme/api"]);
    expect(done.pr).toEqual(done.prs![0]);
    const build = kiln.runs.list({ workItemId: wi.id }).find((r) => r.agent === "implement")!;
    expect(build.startState.repos.map((r) => r.name)).toEqual(["web", "api", "admin"]);
    expect(build.startState.prompt).toContain("## Change set");
    expect(build.startState.prompt).toContain("- admin/ (acme/admin): context");
    for (const p of done.prs!) {
      const [owner, name] = p.repo.split("/");
      const body = (await forge.getPullRequest({ owner: owner!, name: name! }, p.number))!.body;
      expect(body).toContain("## Change set");
      expect(body).toContain(`${p.repo}#${p.number} (this pull request)`);
      const sibling = done.prs!.find((x) => x.repo !== p.repo)!;
      expect(body).toContain(`[${sibling.repo}#${sibling.number}](${sibling.url})`);
    }

    await kiln.workflow.onPullRequestMerged("acme/api", done.prs![1]!.number, "lead");
    expect(kiln.workflow.get(wi.id)!.state).toBe("handed_off");
    await kiln.workflow.onPullRequestMerged("acme/web", done.prs![0]!.number, "lead");
    const closed = kiln.workflow.get(wi.id)!;
    expect(closed.state).toBe("complete");
    expect(closed.prs!.every((p) => p.mergedAt)).toBe(true);
  });

  it("flags the work item when a pull request of the set is closed without merging", async () => {
    const { kiln } = setup(apiAndWeb);
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Featured products", body: "", source: { provider: "api" }, requester: "po@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    await kiln.workflow.onPullRequestClosed("acme/api", done.prs![1]!.number);
    const flagged = kiln.workflow.get(wi.id)!;
    expect(flagged.blockedReason).toMatch(/acme\/api#\d+ was closed/);
    expect(flagged.state).not.toBe("complete");
  });

  it("asks which repositories when the decision is unclear", async () => {
    const unsure: FakeRule = (r) => (r.decision === "repositories" ? { changes_acme_web: 0.5, changes_acme_api: 0.9, changes_acme_admin: 0.1 } : undefined);
    const { kiln } = setup(unsure);
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Featured products", body: "", source: { provider: "api" }, requester: "po@acme.test" });
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["handed_off"]);
    const gate = kiln.gates.list({ workItemId: wi.id }).find((g) => g.name === "repositories")!;
    expect(gate.questions![0]).toMatchObject({ type: "multi_select", options: ["acme/web", "acme/api", "acme/admin"] });
  });

  it("a stack.yaml turns change sets on", async () => {
    const forge = new FakeForge();
    forge.createRepo({ owner: "acme", name: "api" }, { "README.md": "# api\n" });
    forge.createRepo({ owner: "acme", name: "admin" }, { "README.md": "# admin\n" });
    const tree = threeRepos(false);
    tree["stack.yaml"] = [
      "name: shop",
      "services:",
      "  api: { repo: acme/api, start: pnpm dev, port: 3000 }",
      "  web: { repo: acme/web, start: pnpm dev, port: 4000, env: { NEXT_PUBLIC_API_URL: '${services.api.url}' }, env_public: [NEXT_PUBLIC_API_URL] }",
      "  admin: { repo: acme/admin, start: pnpm dev, port: 4001 }",
      "",
    ].join("\n");
    const { kiln } = createTestKiln({ tree, forge, decide: { primary: new FakeProvider([apiAndWeb, heuristicRule]) }, preview: false });
    expect(kiln.defs.current("webapp").parsed.stack?.services.api?.port).toBe(3000);
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Featured products", body: "", source: { provider: "api" }, requester: "po@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.prs!.map((p) => p.repo)).toEqual(["acme/web", "acme/api"]);
  });

  it("without change_sets a multi-repository factory still picks one repository", async () => {
    const pickApi: FakeRule = (r) => (r.decision === "repository" ? { repository: { "acme/web": 0.1, "acme/api": 0.9, "acme/admin": 0.1 } } : undefined);
    const { kiln, decide } = setup(pickApi, false);
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix rounding", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"]);
    expect(done.prs!.map((p) => p.repo)).toEqual(["acme/api"]);
    expect(decide.calls.some((c) => c.decision === "repositories")).toBe(false);
  });
});

describe("pipeline triage fast path", () => {
  const confident: FakeRule = (r) => (r.decision === "triage" ? { kind: { bug: 0.95, feature: 0.05 }, size: { s: 0.9, m: 0.1 } } : undefined);
  const withPipeline = (fastPath?: boolean) =>
    sampleTree({
      "pipelines/service.yaml": `stages:\n  - { id: triage, agent: triage${fastPath === undefined ? "" : `, fast_path: ${fastPath}`} }\n  - { id: implement, agent: implement }\n  - { id: handoff, action: handoff }\n`,
    });
  const triageRuns = async (fastPath?: boolean) => {
    const { kiln } = createTestKiln({ tree: withPipeline(fastPath), decide: { primary: new FakeProvider([confident, heuristicRule]) }, preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Checkout returns 500", body: "", source: { provider: "api" }, requester: "a@acme.test", pipeline: "service" });
    await kiln.workflow.advance(wi.id);
    return kiln.runs.list({ workItemId: wi.id }).filter((r) => r.agent === "triage");
  };

  it("runs the triage agent with fast_path: false even when the decision is confident", async () => {
    expect(await triageRuns(false)).toHaveLength(1);
  });

  it("skips the triage agent by default when the decision is confident", async () => {
    expect(await triageRuns()).toHaveLength(0);
  });

  it("shows triage each open task's description and asks it to read a task before calling it a duplicate", async () => {
    const { kiln } = createTestKiln({ tree: withPipeline(false), decide: { primary: new FakeProvider([confident, heuristicRule]) }, preview: false });
    const older = await kiln.workflow.create({ factory: "webapp", title: "Check vulnerabilities.", body: "Run the dependency audit\nfor the web app only.", source: { provider: "api" }, requester: "a@acme.test", dedupe: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix the open Dependabot alerts", body: "", source: { provider: "api" }, requester: "a@acme.test", pipeline: "service", dedupe: false });
    await kiln.workflow.advance(wi.id);
    const prompt = kiln.runs.list({ workItemId: wi.id }).find((r) => r.agent === "triage")!.startState.prompt;
    expect(prompt).toContain(`- ${older.id}: Check vulnerabilities. — Run the dependency audit for the web app only.`);
    expect(prompt).toContain("A similar title is not enough: read the task (get_task)");
  });

  it("never folds a new run of a scheduled task into its earlier run, but still folds other duplicates", async () => {
    let first = "";
    const agents = fakeAgents();
    // A triage agent that judges by title alone and calls every request a duplicate of the first task.
    const triage = new FakeHarness(async ({ opts }) => {
      await opts.sandbox.writeFile(opts.cwd ? `${opts.cwd}/.kiln/result.json` : ".kiln/result.json", JSON.stringify({ kind: "chore", size: "s", duplicateOf: first }));
      return { summary: "triaged" };
    });
    const run = async (source: { provider: "schedule" | "api"; automation?: string }) => {
      const { kiln } = createTestKiln({ tree: withPipeline(false), decide: { primary: new FakeProvider([confident, heuristicRule]) }, preview: false, harness: (type, agentType) => (agentType === "TRIAGE" ? triage : agents(type, agentType)) });
      const a = await kiln.workflow.create({ factory: "webapp", title: "cve-scan (nightly)", body: "Search for new CVEs.", source, requester: "schedule", pipeline: "service", dedupe: false });
      first = a.id;
      const b = await kiln.workflow.create({ factory: "webapp", title: "cve-scan (nightly)", body: "Search for new CVEs.", source, requester: "schedule", pipeline: "service", dedupe: false });
      await kiln.workflow.advance(b.id);
      return { b: kiln.workflow.get(b.id)!, prompt: kiln.runs.list({ workItemId: b.id }).find((r) => r.agent === "triage")!.startState.prompt };
    };
    const scheduled = await run({ provider: "schedule", automation: "cve-scan" });
    expect(scheduled.prompt).not.toContain(first);
    expect(scheduled.b.duplicateOf).toBeUndefined();
    expect(scheduled.b.state).not.toBe("cancelled");
    expect(scheduled.b.triage?.duplicateOf).toBeUndefined();
    const manual = await run({ provider: "api" });
    expect(manual.b).toMatchObject({ state: "cancelled", duplicateOf: first });
  });
});

describe("spec stage failures", () => {
  it("does not ask to approve a spec the agent could not write: it retries once, then parks and asks why", async () => {
    const failing = new FakeHarness(async () => {
      throw new Error("setup command failed: pnpm install --frozen-lockfile");
    });
    const agents = fakeAgents();
    let specRuns = 0;
    const { kiln } = createTestKiln({
      harness: (type, agentType) => {
        if (agentType !== "SPEC") return agents(type, agentType);
        specRuns++;
        return failing;
      },
    });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Redesign the billing page",
      body: "- show invoices\n- show plan",
      source: { provider: "api" },
      requester: "a@acme.test",
    });
    void kiln.workflow.advance(wi.id);
    const parked = await waitFor(kiln, wi.id, ["blocked"]);
    expect(parked.blockedReason).toContain("setup command failed");
    expect(specRuns).toBe(2);
    const gates = kiln.gates.list({ workItemId: wi.id });
    expect(gates.some((g) => g.kind === "spec")).toBe(false);
    expect(gates.find((g) => g.name === "spec-failed")).toMatchObject({ kind: "question", state: "open" });
    expect(gates.find((g) => g.name === "spec-failed")!.question).toContain("setup command failed");
  });

  it("resumes a task whose question expired when someone sends a message", async () => {
    const failing = new FakeHarness(async () => {
      throw new Error("setup command failed: npm ci");
    });
    const agents = fakeAgents();
    let specRuns = 0;
    const { kiln } = createTestKiln({
      preview: false,
      harness: (type, agentType) => (agentType === "SPEC" && ++specRuns <= 2 ? failing : agents(type, agentType)),
    });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Redesign the billing page",
      body: "- show invoices",
      source: { provider: "api" },
      requester: "a@acme.test",
    });
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["blocked"]);
    const question = kiln.gates.list({ workItemId: wi.id, state: "open" }).find((g) => g.name === "spec-failed")!;
    kiln.store.put(C.gates, { ...question, state: "expired", decidedBy: "kiln:expiry" });

    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "try again" });
    const resumed = await waitFor(kiln, wi.id, ["awaiting_spec"]);
    expect(resumed.blockedReason).toBeUndefined();
    expect(resumed.conversation.some((m) => m.role === "human" && m.text === "try again")).toBe(true);
  });

  it("retries a blocked task at the stage that stopped, closing the question it left", async () => {
    const failing = new FakeHarness(async () => {
      throw new Error("setup command failed: npm ci");
    });
    const agents = fakeAgents();
    let specRuns = 0;
    const { kiln } = createTestKiln({
      preview: false,
      harness: (type, agentType) => (agentType === "SPEC" && ++specRuns <= 2 ? failing : agents(type, agentType)),
    });
    const wi = await kiln.workflow.create({
      factory: "webapp",
      title: "Redesign the billing page",
      body: "- show invoices",
      source: { provider: "api" },
      requester: "a@acme.test",
    });
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["blocked"]);
    const question = kiln.gates.list({ workItemId: wi.id, state: "open" }).find((g) => g.name === "spec-failed")!;

    // Returns as soon as the task is unblocked, without waiting for the spec run.
    expect((await kiln.workflow.retry(wi.id, "a@acme.test")).state).toBe("planning");
    expect(kiln.gates.get(question.id)).toMatchObject({ state: "expired", decision: "retry", decidedBy: "a@acme.test" });
    await waitFor(kiln, wi.id, ["awaiting_spec"]);
    await expect(kiln.workflow.retry(wi.id, "a@acme.test")).rejects.toMatchObject({ code: "conflict" });
  });

  it("only adds a message to the conversation when the task is not blocked", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix typo", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    await kiln.workflow.message(wi.id, { by: "a@acme.test", text: "also the footer" });
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe(wi.state);
    expect(after.conversation.at(-1)).toMatchObject({ role: "human", text: "also the footer" });
  });
});

describe("spec review", () => {
  const specGate = async (kiln: ReturnType<typeof createTestKiln>["kiln"], id: string) => {
    void kiln.workflow.advance(id);
    await waitFor(kiln, id, ["awaiting_spec"]);
    return kiln.gates.list({ workItemId: id, state: "open" }).find((g) => g.kind === "spec")!;
  };
  /** The fake spec agent, reporting `result` instead of its own. */
  const specReporting = (result: object) =>
    new FakeHarness(async (ctx) => {
      const out = await fakeAgentScript(ctx);
      await ctx.opts.sandbox.writeFile(`${ctx.opts.cwd}/.kiln/result.json`, JSON.stringify(result));
      return out;
    });
  const create = (kiln: ReturnType<typeof createTestKiln>["kiln"]) =>
    kiln.workflow.create({
      factory: "webapp",
      title: "Redesign the billing page",
      body: "- show invoices\n- show plan",
      source: { provider: "api" },
      requester: "a@acme.test",
    });

  it("asks the spec agent for the why, the goal and the approach", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await create(kiln);
    await specGate(kiln, wi.id);
    const prompt = kiln.runs.list().find((r) => r.workItemId === wi.id && r.stage === "spec")!.startState.prompt;
    expect(prompt).toContain("why this change is needed");
    expect(prompt).toContain("the goal");
    expect(prompt).toContain("open question instead of inventing one");
  });

  it("opens with why, goal and approach, then the criteria, out of scope, risks and open questions", async () => {
    const agents = fakeAgents();
    const spec = specReporting({
      why: "Finance cannot find old invoices and files tickets.",
      goal: "Invoices are self-serve; billing tickets drop.",
      approach: "List invoices on the billing page.",
      criteria: ["AC1: The billing page lists the last 12 invoices"],
      outOfScope: ["Editing invoices"],
      risks: [],
      openQuestions: ["Show credit notes too?"],
    });
    const { kiln } = createTestKiln({ preview: false, harness: (type, agentType) => (agentType === "SPEC" ? spec : agents(type, agentType)) });
    const wi = await create(kiln);
    const gate = await specGate(kiln, wi.id);
    const q = gate.question!;
    expect(q.indexOf("Why: Finance")).toBeGreaterThanOrEqual(0);
    expect(q.indexOf("Why:")).toBeLessThan(q.indexOf("Goal:"));
    expect(q.indexOf("Goal:")).toBeLessThan(q.indexOf("Approach:"));
    expect(q.indexOf("Approach:")).toBeLessThan(q.indexOf("Acceptance criteria:"));
    expect(q.indexOf("Acceptance criteria:")).toBeLessThan(q.indexOf("- AC1:"));
    expect(q).toContain("Out of scope:\n- Editing invoices");
    expect(q).not.toContain("Risks and trade-offs");
    expect(q).toContain("Open questions:\n- Show credit notes too?");
    expect(kiln.workflow.get(wi.id)!.spec).toMatchObject({
      why: expect.stringContaining("Finance"),
      goal: expect.any(String),
      outOfScope: ["Editing invoices"],
    });
  });

  it("still opens the gate for a result without the new fields", async () => {
    const agents = fakeAgents();
    const spec = specReporting({ criteria: ["AC1: The billing page lists invoices"], stories: [], openQuestions: [] });
    const { kiln } = createTestKiln({ preview: false, harness: (type, agentType) => (agentType === "SPEC" ? spec : agents(type, agentType)) });
    const wi = await create(kiln);
    const q = (await specGate(kiln, wi.id)).question!;
    expect(q.startsWith("- AC1: The billing page lists invoices")).toBe(true);
    expect(q).not.toContain("Why:");
  });
});

describe("retrying a spec", () => {
  type K = ReturnType<typeof createTestKiln>["kiln"];
  const specRuns = (kiln: K, id: string) => kiln.runs.list().filter((r) => r.workItemId === id && r.stage === "spec");
  const openSpecGate = (kiln: K, id: string) => kiln.gates.list({ workItemId: id, state: "open" }).find((g) => g.kind === "spec");
  /** Waits for a spec gate other than `previous` to open. */
  const nextSpecGate = async (kiln: K, id: string, previous?: string) => {
    const start = Date.now();
    for (;;) {
      const g = openSpecGate(kiln, id);
      if (g && g.id !== previous) return g;
      if (Date.now() - start > 15_000)
        throw new Error(`timed out waiting for a new spec gate; state is ${kiln.workflow.get(id)?.state} (${kiln.workflow.get(id)?.blockedReason ?? ""})`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const billing = (kiln: K) =>
    kiln.workflow.create({
      factory: "webapp",
      title: "Redesign the billing page",
      body: "- show invoices\n- show plan",
      source: { provider: "api" },
      requester: "a@acme.test",
    });

  it("writes the spec again from scratch on the chosen model, for that run only", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await billing(kiln);
    const seen = new Set<string>();
    /** The spec runs since the last call: one, or two when the criteria were rewritten. */
    const newRuns = () => {
      const runs = specRuns(kiln, wi.id).filter((r) => !seen.has(r.id));
      for (const r of runs) seen.add(r.id);
      return runs;
    };
    void kiln.workflow.advance(wi.id);
    const first = await nextSpecGate(kiln, wi.id);
    newRuns();
    await kiln.gates.decide(first.id, { decision: "reject", answer: "Cover refunds too", by: "a@acme.test", via: "web" });
    const before = await nextSpecGate(kiln, wi.id, first.id);
    expect(newRuns().map((r) => r.startState.prompt)).toEqual([expect.stringContaining("Requested changes: Cover refunds too")]);

    await kiln.workflow.retrySpec(before.id, { by: "a@acme.test", via: "web", model: "claude-haiku-5-5" });
    expect(kiln.gates.get(before.id)).toMatchObject({ state: "expired", decision: "retry", decidedBy: "a@acme.test" });
    const gate = await nextSpecGate(kiln, wi.id, before.id);
    const retried = newRuns();
    expect(retried.length).toBeGreaterThan(0);
    for (const r of retried) {
      expect(r.model).toBe("claude-haiku-5-5");
      expect(r.startState.prompt).not.toContain("Requested changes");
      expect(r.startState.prompt).not.toContain("Cover refunds too");
    }
    expect(gate.question).toContain("Written by spec (claude-haiku-5-5)");
    const item = kiln.workflow.get(wi.id)!;
    expect(item.spec!.model).toBe("claude-haiku-5-5");
    expect(item.conversation.some((m) => m.text === "spec retried by a@acme.test (claude-haiku-5-5)")).toBe(true);

    await kiln.gates.decide(gate.id, { decision: "reject", answer: "Shorter", by: "a@acme.test", via: "web" });
    await nextSpecGate(kiln, wi.id, gate.id);
    const [after, ...more] = newRuns();
    expect(more).toHaveLength(0);
    expect(after!.model).toBe("claude-sonnet-5-5");
    expect(after!.startState.prompt).toContain("Requested changes: Shorter");
    expect(after!.startState.prompt).not.toContain("Cover refunds too");
  });

  it("retries from the question a failed spec run left, once the cause is fixed", async () => {
    const agents = fakeAgents();
    let specRuns = 0;
    const failing = new FakeHarness(async () => {
      throw new Error("setup command failed: corepack could not download pnpm");
    });
    const { kiln } = createTestKiln({
      preview: false,
      harness: (type, agentType) => (agentType === "SPEC" && ++specRuns <= 2 ? failing : agents(type, agentType)),
    });
    const wi = await billing(kiln);
    void kiln.workflow.advance(wi.id);
    await waitFor(kiln, wi.id, ["blocked"]);
    const question = kiln.gates.list({ workItemId: wi.id, state: "open" }).find((g) => g.name === "spec-failed")!;
    expect(kiln.inbox.list({ user: "a@acme.test", scope: "team" }).items.find((i) => i.gateId === question.id)!.actions).toEqual(["answer", "reject", "retry"]);
    await kiln.workflow.retrySpec(question.id, { by: "a@acme.test", via: "web" });
    expect(kiln.gates.get(question.id)).toMatchObject({ state: "expired", decision: "retry" });
    const gate = await nextSpecGate(kiln, wi.id);
    expect(gate.question).toContain("Written by spec");
    expect(kiln.workflow.get(wi.id)!.state).toBe("awaiting_spec");
  });

  it("only retries an open spec gate, and only on a router the factory defines", async () => {
    const { kiln } = createTestKiln({ preview: false });
    const wi = await billing(kiln);
    void kiln.workflow.advance(wi.id);
    const gate = await nextSpecGate(kiln, wi.id);
    expect(kiln.workflow.retryOptions(gate.id)).toMatchObject({ agent: "spec", harness: "claude-code", routers: [] });
    expect(kiln.inbox.list({ user: "a@acme.test", scope: "team" }).items.find((i) => i.gateId === gate.id)!.actions).toEqual([
      "approve",
      "request_changes",
      "retry",
    ]);
    await expect(kiln.workflow.retrySpec(gate.id, { by: "a@acme.test", via: "web", model: "router:nope" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(kiln.workflow.retrySpec("gate_missing", { by: "a@acme.test", via: "web" })).rejects.toMatchObject({ code: "resource_not_found" });
    await kiln.gates.decide(gate.id, { decision: "approve", by: "a@acme.test", via: "web" });
    await expect(kiln.workflow.retrySpec(gate.id, { by: "a@acme.test", via: "web" })).rejects.toMatchObject({ code: "conflict" });
  });
});
