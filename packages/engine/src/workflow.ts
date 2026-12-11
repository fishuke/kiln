import { z } from "zod";
import { BUILTIN_DECISIONS, runDecision, top } from "@kiln/decide";
import type { ResolvedFactory } from "@kiln/definitions";
import { collectPlaywrightEvidence, criteriaCovered, previewCard } from "@kiln/evidence";
import type { RepoRef } from "@kiln/integrations";
import { evalBool, type Decision, type PipelineStage } from "@kiln/schema";
import { foremanPrompt, movesWork, parseActions, type ForemanActions } from "./agent-foreman";
import { correlationKeys } from "./dedupe";
import { KilnError, retriesAutomatically } from "./errors";
import { BUILTIN_GATES } from "./gates";
import type { Kiln } from "./kiln";
import { isActive, transition, TRANSITIONS } from "./state";
import { changedRepos, joinChangeSet, migrateWorkItem, prFor, setRepos, upsertPr, withChangeSetSection } from "./change-set";
import { fileUrl } from "./media";
import { reportedPullRequest } from "./runs";
import { SESSION_INSTRUCTIONS, sessionPrompt, uploadUrls } from "./session-prompt";
import { routeSession } from "./session-routing";
import { C, newId, type Artifact, type ForemanEvent, type Attachment, type ExecutionOverrides, type Gate, type Run, type RunMode, type Source, type WorkItem, type WorkItemState } from "./types";

export type StageKind = "triage" | "spec" | "build" | "verify" | "review" | "preview" | "handoff" | "custom" | "blueprint";
export type PlanStage = PipelineStage & { kind: StageKind };
type Plan = { mode: "pipeline" | "foreman" | "direct" | "blueprint" | "agent" | "session"; stages: PlanStage[]; cursor: number };
/** A session work item (ADR-021): turns run so far, Claude's session id, and messages waiting for the next turn. */
type SessionState = { turns: number; harnessSessionId?: string; pending: { by: string; text: string }[]; videoAsked?: boolean; prAttempts?: number; prRetryAt?: string };
type Item = WorkItem & { plan?: Plan; session?: SessionState; pendingDiff?: { additions: number; deletions: number; files: number } };

const TYPE_TO_KIND: Record<string, StageKind> = {
  TRIAGE: "triage",
  SPEC: "spec",
  IMPLEMENT: "build",
  VERIFY: "verify",
  REVIEW: "review",
};

/** What a run reports as the paths it changed (Run.result.changedFiles). */
const ChangedFiles = z.array(z.string()).max(200);

/**
 * Files whose change a person sees in a browser or app: pages, styles and UI components (.html, .css, .scss, .sass,
 * .less, .jsx, .tsx, .vue, .svelte, .astro). Tests, stories and files under test folders are excluded.
 */
export function isVisibleFile(path: string): boolean {
  if (/(^|\/)(__tests__|e2e|tests?)\//.test(path) || /\.(test|spec|stories)\.[a-z]+$/i.test(path)) return false;
  return /\.(html?|css|scss|sass|less|jsx|tsx|vue|svelte|astro)$/i.test(path);
}

type StepResult = "continue" | "wait" | "done";

/** A run ended on a temporary platform error (network, restart) after its own retries: the stage runs again later. */
class TemporaryError extends Error {}
/** A person stopped the stage's run (cancel, interrupt or pause): not the agent's failure, so nothing is retried. */
class StoppedError extends Error {}

/** Waits between stage retries after temporary errors (1, 2, 5, 10, 20, 30 minutes); past the last one the task stops. */
const STAGE_RETRY_MS = [1, 2, 5, 10, 20, 30].map((m) => m * 60_000);
/** How many restarts in a row may cut off the same stage before the task stops instead of picking up again. */
const RESTART_RESUMES = 2;
/** Waits before Kiln tries again to open a session's pull request (1, 5, 15 minutes); past the last one it stops. */
const SESSION_PR_RETRY_MS = [1, 5, 15].map((m) => m * 60_000);
/** Screenshots a pull request shows inline live on this branch of its repository, never on the pull request's own. */
const EVIDENCE_BRANCH = "kiln/evidence";
const EVIDENCE_MAX_BYTES = 5 * 1024 * 1024;
const EVIDENCE_MAX_FILES = 8;
/** Agent-foreman events that show the task moved on since the last restart (ADR-025). */
const RESTART_RESETS: ForemanEvent["type"][] = ["run_finished", "message", "gate_decided", "ci"];

function specFrom(wi: WorkItem, res: SpecResult, run: Run): NonNullable<WorkItem["spec"]> {
  return {
    path: res.specPath ?? `docs/specs/${wi.id}.md`,
    ...(res.why ? { why: res.why } : {}),
    ...(res.goal ? { goal: res.goal } : {}),
    ...(res.approach ? { approach: res.approach } : {}),
    criteria: res.criteria ?? [],
    stories: res.stories ?? [],
    ...(res.outOfScope?.length ? { outOfScope: res.outOfScope } : {}),
    ...(res.risks?.length ? { risks: res.risks } : {}),
    openQuestions: res.openQuestions ?? [],
    ...(run.model ? { model: run.model } : {}),
  };
}

const STAGE_LABEL: Record<StageKind, string> = { triage: "Triage", spec: "Spec", build: "Implement", verify: "Verify", review: "Review", preview: "Preview", handoff: "Hand off", custom: "", blueprint: "" };

/** A stage's name in words people use; custom and blueprint stages keep their own id. */
export function stageLabel(stage: Pick<PlanStage, "id" | "kind">): string {
  return STAGE_LABEL[stage.kind] || stage.id.charAt(0).toUpperCase() + stage.id.slice(1);
}

type SpecResult = { specPath?: string; why?: string; goal?: string; approach?: string; criteria?: string[]; stories?: string[]; outOfScope?: string[]; risks?: string[]; openQuestions?: string[]; plan?: string };

/** What the spec agent is asked for: the reasoning a reviewer needs before the criteria. */
const SPEC_BRIEF = [
  "Write the spec. Start with why this change is needed (the problem, who has it, what it costs today), the goal (what is better when it ships, and how we will know),",
  "and the approach in plain words. Then numbered, testable acceptance criteria (AC1, AC2, …) and user stories, what is out of scope, and the risks and trade-offs.",
  "Add any other section that helps the reader decide. If the request gives no convincing reason for the change, say so as an open question instead of inventing one.",
].join(" ");

/** The why, goal and approach that open a spec review, then the heading for the criteria. */
function specOverview(spec: NonNullable<WorkItem["spec"]>): string[] {
  const parts = ([["Why", spec.why], ["Goal", spec.goal], ["Approach", spec.approach]] as const).filter(([, text]) => text?.trim());
  if (!parts.length) return [];
  return [...parts.flatMap(([label, text]) => [`${label}: ${text!.trim()}`, ""]), "Acceptance criteria:"];
}

/** The start of a task's description for a one-line list entry: ` — <first 160 characters>`, or nothing. */
function excerpt(body: string | undefined, max = 160): string {
  const flat = (body ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  return ` — ${flat.length > max ? `${flat.slice(0, max - 1)}…` : flat}`;
}

/** Both tasks come from the same scheduled automation: a recurring task that repeats on purpose. */
function sameSchedule(a: WorkItem, b: WorkItem): boolean {
  return Boolean(a.source.automation) && a.source.automation === b.source.automation && (a.source.provider === "schedule" || b.source.provider === "schedule");
}

function section(title: string, items: string[] | undefined): string[] {
  return items?.length ? [`${title}:`, ...items.map((i) => `- ${i}`)] : [];
}

/**
 * Drives each work item through its stages. The foreman picks the shortest path from triage
 * and typed decisions; a pipeline definition, when present, fixes the graph instead. Each step
 * persists the item, so the loop resumes after a restart from the last saved stage.
 */
export class Workflow {
  private readonly locks = new Map<string, Promise<void>>();
  /** Work items being cancelled right now. */
  private readonly cancelling = new Set<string>();
  /** Session work items whose pull request is being opened (or waits for the task's lock to do so). */
  private readonly openingPr = new Set<string>();

  constructor(private readonly k: Kiln) {}

  get(id: string): Item | undefined {
    const wi = this.k.store.get<Item>(C.workItems, id);
    return wi && migrateWorkItem(wi);
  }

  list(filter: { factory?: string; state?: WorkItemState; projectId?: string } = {}): Item[] {
    return this.k.store
      .list<Item>(C.workItems, (w) => (!filter.factory || w.factory === filter.factory) && (!filter.state || w.state === filter.state) && (!filter.projectId || w.projectId === filter.projectId))
      .map((w) => migrateWorkItem(w))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  private save(wi: Item): Item {
    this.keepHandledReviews(wi);
    wi.updatedAt = this.k.clock.now().toISOString();
    this.k.store.put(C.workItems, wi);
    return wi;
  }

  /**
   * A stage saves the copy of the item it read when it started. Reviews recorded meanwhile (onReviewSubmitted) would be
   * lost with it, and a review handled twice, so the stored list and the copy's are merged. Only this list: it only grows.
   */
  private keepHandledReviews(wi: Item) {
    const stored = this.k.store.get<Item>(C.workItems, wi.id)?.handledReviews;
    if (!stored?.length) return;
    wi.handledReviews = [...new Set([...stored, ...(wi.handledReviews ?? [])])].slice(-50);
  }

  /** Change fields of a stored item (not its state) and save it. */
  update(id: string, fn: (wi: Item) => void): Item | undefined {
    const wi = this.get(id);
    if (!wi) return undefined;
    fn(wi);
    return this.save(wi);
  }

  private move(wi: Item, to: WorkItemState, reason: string): Item {
    const from = wi.state;
    const next = transition(wi, to, this.k.clock.now().toISOString()) as Item;
    if (from !== to) delete next.stageOverride;
    this.save(next);
    if (from !== to) this.k.bus.publish("work_item.stage_changed", { workItemId: wi.id, factory: wi.factory, from, to, reason });
    return next;
  }

  private say(wi: Item, from: string, role: "foreman" | "agent" | "system", text: string) {
    wi.conversation.push({ at: this.k.clock.now().toISOString(), from, role, text });
  }

  async create(input: {
    factory: string;
    title: string;
    body: string;
    source: Source;
    requester: string;
    projectId?: string;
    pipeline?: string;
    budgetUsd?: number;
    trackerKey?: string;
    directAgent?: string;
    prompt?: string;
    attachments?: Attachment[];
    conversationId?: string;
    mode?: RunMode;
    /** Work on this branch instead of a generated kiln/<id>-<slug> one. */
    branch?: string;
    execution?: ExecutionOverrides;
    /** An identity for the incident (alert fingerprint, ticket id); reports with the same key share a task. */
    correlationKey?: string;
    /** false: always start a new task, even when an open one looks like the same work. */
    dedupe?: boolean;
    /** A session work item (ADR-021): `directAgent` works it in turns, in one kept sandbox. */
    session?: boolean;
    /** owner/name of the factory repository to change, when the request already knows it. */
    repo?: string;
  }): Promise<WorkItem & { deduplicated?: { into: string; reason: string; score: number } }> {
    // The same incident reported again (an alarm and a user report, or the same alert twice) joins the open task.
    if (input.dedupe !== false) {
      const report = { factory: input.factory, title: input.title, body: input.body, source: input.source, requester: input.requester, trackerKey: input.trackerKey, correlationKey: input.correlationKey, attachments: input.attachments };
      const match = this.k.dedupe.find(report);
      if (match) {
        const target = this.k.dedupe.attach(match.target.id, report, match);
        void this.k.notify(target, `Also reported via ${input.source.provider}; this is being handled in ${this.k.link(`/runs/${target.id}`)}.`, { only: input.source });
        return { ...target, deduplicated: { into: target.id, reason: match.reason, score: match.score } };
      }
    }
    const id = newId("wi");
    const sha = this.k.defs.shaFor(input.factory, id);
    const resolved = this.k.defs.resolved(sha);
    const now = this.k.clock.now().toISOString();
    const wi: Item = {
      id,
      factory: input.factory,
      title: input.title.slice(0, 200),
      body: input.body,
      source: input.source,
      requester: input.requester,
      state: "received",
      definitionSha: sha,
      loops: {},
      conversation: [{ at: now, from: input.requester, role: "human" as const, text: `${input.title}\n\n${input.body}`.trim(), attachments: input.attachments }],
      attachments: input.attachments ?? [],
      humanTouches: 1,
      costUsd: 0,
      budgetUsd: input.budgetUsd ?? resolved.factory.budgets?.perWorkItemUsd,
      projectId: input.projectId,
      trackerKey: input.trackerKey,
      execution: input.execution,
      pipeline: input.pipeline ?? resolved.factory.defaultPipeline,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.mode && input.mode !== "normal" ? { mode: input.mode } : {}),
      ...(input.branch ? { branch: input.branch } : {}),
      correlationKeys: correlationKeys({ source: input.source, trackerKey: input.trackerKey, correlationKey: input.correlationKey, body: input.body }),
      createdAt: now,
      updatedAt: now,
    };
    if (input.repo) {
      if (resolved.factory.repositories.some((r) => `${r.owner}/${r.name}`.toLowerCase() === input.repo!.toLowerCase())) setRepos(wi, [{ repo: input.repo, role: "changed" }]);
      else this.k.audit("kiln", "work_item.repo_ignored", id, { repo: input.repo, reason: "not a repository of the factory" });
    }
    // A simple factory: every request is one agent's session, whatever started it.
    const session = input.session || (resolved.factory.flow === "simple" && !input.pipeline);
    if (session) {
      // A foreman does not code: a session on the foreman goes to the factory's implementer.
      const named = input.directAgent ? resolved.agents[input.directAgent] : undefined;
      const agent = named && named.agentType !== "FOREMAN" ? named.name : (this.agentFor(wi, "IMPLEMENT") ?? this.agentFor(wi, "CUSTOM") ?? named?.name ?? this.agentFor(wi, "FOREMAN")!);
      wi.plan = { mode: "session", cursor: 0, stages: [{ id: "session", agent, kind: "build" }] };
      wi.session = { turns: 0, pending: [] };
    } else if (input.directAgent) {
      const agent = resolved.agents[input.directAgent];
      const kind = (agent && TYPE_TO_KIND[agent.agentType]) ?? "custom";
      wi.plan = { mode: "direct", cursor: 0, stages: [{ id: input.directAgent, agent: input.directAgent, kind }] };
      if (input.prompt) this.say(wi, "automation", "system", input.prompt);
    }
    this.save(wi);
    this.k.bus.publish("work_item.created", { workItemId: id, factory: input.factory, source: input.source.provider });
    this.k.audit(input.requester, "work_item.created", id, { factory: input.factory, source: input.source });
    return wi;
  }

  /**
   * Fold a task into another one that handles the same incident: its report, files and origin
   * join the target, and it closes with a link there.
   */
  async foldInto(id: string, targetId: string, reason: "triage" | "key" | "similarity" = "triage") {
    const wi = this.get(id);
    const target = this.get(targetId);
    if (!wi || !target || id === targetId) return undefined;
    this.k.dedupe.attach(targetId, { factory: wi.factory, title: wi.title, body: wi.body, source: wi.source, requester: wi.requester, trackerKey: wi.trackerKey, attachments: wi.attachments }, { reason, score: 1 }, id);
    const fresh = this.get(id)!;
    fresh.duplicateOf = targetId;
    this.say(fresh, "foreman", "foreman", `Same work as ${targetId}; continuing there.`);
    this.save(fresh);
    for (const g of this.k.gates.list({ workItemId: id, state: "open" })) this.k.store.put(C.gates, { ...g, state: "expired", decidedBy: "kiln:duplicate" });
    const closed = this.move(this.get(id)!, "cancelled", `duplicate of ${targetId}`);
    await this.k.notify(closed, `This is the same as work already in progress; follow it at ${this.k.link(`/runs/${targetId}`)}.`);
    return closed;
  }

  /** Record a human interaction: a message, a decision, a steering note. */
  touch(id: string, by: string, text: string) {
    const wi = this.get(id);
    if (!wi) return;
    wi.humanTouches += 1;
    this.say(wi, by, "system", text);
    this.save(wi);
  }

  addMessage(id: string, from: string, text: string, attachments: Attachment[] = []) {
    const wi = this.get(id);
    if (!wi) return;
    wi.conversation.push({ at: this.k.clock.now().toISOString(), from, role: "human", text, attachments: attachments.length ? attachments : undefined });
    wi.attachments = [...(wi.attachments ?? []), ...attachments];
    wi.humanTouches += 1;
    this.save(wi);
  }

  /**
   * A person's message on a task: it answers the open question (unless it comes from a run), otherwise
   * joins the conversation and resumes a task left blocked with nothing open, such as an expired question.
   */
  async message(id: string, input: { by: string; text: string; attachments?: Attachment[]; via?: string; fromRun?: boolean }) {
    const wi = this.get(id);
    if (!wi) throw new KilnError("resource_not_found", `unknown work item ${id}`);
    const attachments = input.attachments ?? [];
    const open = this.k.gates.list({ workItemId: id, state: "open" });
    // Only someone who may decide the question answers it; anyone else's message joins the conversation.
    const question = input.fromRun ? undefined : open.find((g) => g.kind === "question" && !g.command && this.k.gates.mayDecide(g, input.by));
    if (question) {
      if (attachments.length) this.addMessage(id, input.by, `Attached ${attachments.map((a) => a.name).join(", ")}`, attachments);
      await this.k.gates.decide(question.id, { decision: "answer", answer: input.text, by: input.by, via: input.via ?? "web" });
      return this.get(id)!;
    }
    // A session's follow-up, from any channel, is its next turn (ADR-021).
    if (this.isSession(wi) && !input.fromRun && isActive(wi.state)) {
      await this.sessionMessage(id, input.by, input.text, input.via ?? "web", attachments);
      return this.get(id)!;
    }
    this.addMessage(id, input.by, input.text, attachments);
    // The factory's "Who can send follow-ups" setting: anyone else's message is kept but does not steer the task.
    if (!input.fromRun && !this.k.runs.mayFollowUpTask(wi, input.by)) {
      this.k.audit(input.by, "work_item.followup_declined", id, { via: input.via });
      return this.get(id)!;
    }
    if (this.isAgentMode(wi) && !input.fromRun) {
      if (wi.state === "blocked") this.unblock(id, `resumed after a message from ${input.by}`);
      this.queue(id, "message", `${input.by}: ${input.text}${attachments.length ? ` (attached ${attachments.map((a) => a.name).join(", ")})` : ""}`);
      return this.get(id)!;
    }
    if (!input.fromRun && wi.state === "blocked" && !open.length) void this.resume(id, `resumed after a message from ${input.by}`);
    // Waiting for its merge, or answered without changes: a message is feedback, and the work goes back to the build stage.
    if (!input.fromRun && wi.state === "handed_off") void this.revise(id, input.by, input.text);
    return this.get(id)!;
  }

  /** Restart a blocked task at the stage that stopped; a question it left open closes as retried. */
  async retry(id: string, by: string) {
    const wi = this.get(id);
    if (!wi) throw new KilnError("resource_not_found", `unknown work item ${id}`);
    if (wi.state !== "blocked") throw new KilnError("conflict", `work item ${id} is ${wi.state}, not blocked`);
    const now = this.k.clock.now().toISOString();
    for (const g of this.k.gates.list({ workItemId: id, state: "open" }))
      if (g.kind === "question" && !g.command) this.k.store.put(C.gates, { ...g, state: "expired", decision: "retry", decidedBy: by, decidedVia: "web", decidedAt: now });
    this.touch(id, by, `retried by ${by}`);
    this.k.audit(by, "work_item.retry", id);
    // A session has no stage to run again: its next turn picks up where the last one stopped.
    if (this.isSession(wi)) {
      const fresh = this.get(id) as Item;
      fresh.session = { ...(fresh.session ?? { turns: 1, pending: [] }), pending: [...(fresh.session?.pending ?? []), { by, text: "Continue where you stopped." }] };
      this.save(fresh);
    }
    void this.resume(id, `retried by ${by}`);
    return this.get(id)!;
  }

  /** An agent-mode task that stopped goes back to work; the foreman decides what to do next. */
  private unblock(id: string, reason: string) {
    const wi = this.get(id)!;
    wi.blockedReason = undefined;
    // A person sent it back to work: restarts count afresh.
    wi.restarts = undefined;
    wi.foreman = { turns: wi.foreman?.turns ?? 0, idleTurns: 0, failedTurns: 0 };
    this.save(wi);
    this.move(wi, "building", reason);
  }

  /** Unblock the task at the stage that stopped; the returned promise settles when the pipeline does. */
  private resume(id: string, reason: string): Promise<void> {
    const wi = this.get(id)!;
    wi.blockedReason = undefined;
    wi.loops = {};
    // A person sent it back to work: restarts count afresh.
    wi.restarts = undefined;
    this.save(wi);
    const stage = wi.plan?.stages[wi.plan.cursor];
    this.move(wi, stage?.kind === "spec" ? "planning" : "building", reason);
    return this.advance(id);
  }

  /**
   * After a restart no stage is in flight. A task that was working picks up again at the stage that was cut off: every
   * stage can run again. Unlike Retry, its loop counts are kept. If restarts keep cutting off the same stage (the stage may be what brings Kiln
   * down), it stops as blocked after `restartResumes` tries (default 2) instead. A session's turn, which owes a person an
   * answer, stops as blocked too. CI waits resume on the tick.
   */
  recoverInterrupted(): { resumed: string[]; stopped: string[] } {
    const working: WorkItemState[] = ["received", "triaging", "planning", "building", "reviewing"];
    const all = this.list().filter((wi) => working.includes(wi.state) && wi.blockedReason !== "waiting for CI");
    const limit = this.k.options.restartResumes ?? RESTART_RESUMES;
    const resumed: string[] = [];
    const stopped: string[] = [];
    for (const wi of all) {
      const item = wi as Item;
      if (this.isSession(item)) {
        this.park(wi.id, "Kiln restarted while this task was working. Retry or send a message to continue.");
        stopped.push(wi.id);
        continue;
      }
      const at = this.restartPoint(item);
      const count = item.restarts?.at === at ? item.restarts.count + 1 : 1;
      if (count > limit) {
        const why = limit === 0 ? "picking up after a restart is turned off" : `Kiln restarted ${count} times in a row while this task was at ${at}`;
        this.park(wi.id, `Kiln restarted while this task was working and ${why}, so it stopped. Retry or send a message to continue.`);
        stopped.push(wi.id);
        continue;
      }
      // Runs the restart cut off ended after the task's last save; read that before this save moves it.
      const since = item.updatedAt;
      item.restarts = { at, count };
      if (!this.isAgentMode(item)) this.say(item, "kiln", "system", `Kiln restarted while this task was working. Picking up again at ${at}.`);
      this.save(item);
      resumed.push(wi.id);
      this.k.audit("kiln:restart", "work_item.resumed_after_restart", wi.id, { at, count });
      // An agent foreman picks up where it was: it hears which runs were cut off and decides.
      if (this.isAgentMode(item)) {
        const cut = this.k.runs.list({ workItemId: wi.id }).filter((r) => r.status !== "succeeded" && r.finishedAt && r.finishedAt >= since && r.stage !== "foreman");
        this.queue(wi.id, "restarted", `Kiln restarted while this task was working.${cut.length ? ` Runs cut off: ${cut.map((r) => `${r.agent} (${r.id})`).join(", ")}.` : ""} Decide what to run again.`);
        continue;
      }
      void this.advance(wi.id);
    }
    return { resumed, stopped };
  }

  /**
   * Where a restart cut a task off: the same point twice in a row counts toward the restart limit. An agent foreman's
   * turns move on with every restart, so its count stays until a run or a person moves the task on (see `queue`).
   */
  private restartPoint(wi: Item): string {
    if (wi.plan?.mode === "agent") return "the foreman's work";
    const stage = wi.plan?.stages[wi.plan.cursor];
    return stage ? `stage ${stage.id}` : "the start";
  }

  park(id: string, reason: string) {
    const wi = this.get(id);
    if (!wi || !isActive(wi.state) || wi.state === "blocked") return;
    wi.blockedReason = reason;
    this.move(wi, "blocked", reason);
  }

  /** Cancel the work item and stop every run of it (and their subagents) that is still going. */
  async cancel(id: string, by: string) {
    // While its runs stop, the stage that waits on them must not open a could-not-finish gate or park the task.
    this.cancelling.add(id);
    try {
      for (const r of this.k.runs.list({ workItemId: id })) await this.k.runs.cancelTree(r.id, by);
    } finally {
      this.cancelling.delete(id);
    }
    const wi = this.get(id);
    if (!wi || !isActive(wi.state)) return wi;
    for (const g of this.k.gates.list({ workItemId: id, state: "open" })) this.k.store.put(C.gates, { ...g, state: "expired", decidedBy: by });
    this.k.audit(by, "work_item.cancelled", id);
    void this.k.stacks.destroyFor(id).catch(() => undefined);
    void this.k.runs.releaseSession(id);
    return this.move(wi, "cancelled", `cancelled by ${by}`);
  }

  /** Serialize advances per item; safe to call from events, timers and the API at once. */
  advance(id: string): Promise<void> {
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(() => this.run(id)).catch((err) => {
      const wi = this.get(id);
      if (err instanceof StoppedError && (this.cancelling.has(id) || !wi || !isActive(wi.state))) return;
      if (wi && isActive(wi.state) && err instanceof TemporaryError) {
        const n = wi.loops["temporary-errors"] ?? 0;
        const wait = (this.k.options.stageRetryDelaysMs ?? STAGE_RETRY_MS)[n];
        if (wait !== undefined) {
          wi.loops["temporary-errors"] = n + 1;
          wi.retryAt = new Date(this.k.clock.now().getTime() + wait).toISOString();
          this.save(wi);
          return;
        }
      }
      if (wi && isActive(wi.state)) {
        wi.blockedReason = err instanceof Error ? err.message : String(err);
        this.say(wi, "kiln", "system", `Stopped: ${wi.blockedReason}`);
        this.save(wi);
        try {
          this.move(this.get(id)!, "blocked", wi.blockedReason);
        } catch {
          /* already terminal */
        }
      }
    });
    this.locks.set(id, next);
    return next.finally(() => {
      if (this.locks.get(id) === next) this.locks.delete(id);
    });
  }

  private async run(id: string) {
    for (let guard = 0; guard < 50; guard++) {
      this.applyPendingRevision(id);
      const wi = this.get(id);
      if (!wi || !isActive(wi.state) || wi.state === "blocked") return;
      if (wi.retryAt) {
        if (wi.retryAt > this.k.clock.now().toISOString()) return;
        wi.retryAt = undefined;
        this.save(wi);
      }
      const r = await this.step(wi);
      // The stage finished or now waits: a restart from here on counts afresh. An agent foreman's turn only starts runs,
      // so its count stays until one of them finishes (see `queue`).
      const after = this.get(id);
      if (after?.restarts && !this.isAgentMode(after)) {
        after.restarts = undefined;
        this.save(after);
      }
      if (r !== "continue" && !this.applyPendingRevision(id)) return;
    }
  }

  /** Findings that could not reach the stage at work send the task back to build now that it ended (see onReviewSubmitted). */
  private applyPendingRevision(id: string): boolean {
    const pending = this.k.store.get<PendingRevision>(C.pendingRevisions, id);
    if (!pending) return false;
    const wi = this.get(id);
    const idx = wi?.plan?.stages.findIndex((st) => st.kind === "build") ?? -1;
    // A blocked task keeps them until it runs again; a finished one has nothing to build.
    if (wi?.state === "blocked") return false;
    this.k.store.delete(C.pendingRevisions, id);
    if (!wi || !isActive(wi.state) || idx < 0) return false;
    for (const g of this.k.gates.list({ workItemId: id, state: "open" })) if (g.kind === "merge") this.k.store.put(C.gates, { ...g, state: "expired", decidedBy: "kiln:revision" });
    wi.plan!.cursor = idx;
    wi.review = { verdict: "changes_requested", findings: pending.findings, reviewers: pending.reviewers };
    this.save(wi);
    if (wi.state !== "building") this.move(wi, "building", `review from ${pending.reviewers.join(", ")}`);
    return true;
  }

  private resolved(wi: WorkItem): ResolvedFactory {
    return this.k.defs.resolved(wi.definitionSha);
  }

  private agentFor(wi: WorkItem, type: string): string | undefined {
    return Object.values(this.resolved(wi).agents).find((a) => a.agentType === type)?.name;
  }

  private gateDef(wi: WorkItem, name: string) {
    return this.resolved(wi).parsed.gates[name] ?? BUILTIN_GATES[name];
  }

  /** Builds the stage list: from a pipeline file, or the foreman's default path. */
  private initialPlan(wi: Item): Plan {
    const r = this.resolved(wi);
    const pipeline = wi.pipeline ? r.parsed.pipelines[wi.pipeline] : undefined;
    if (pipeline) {
      return {
        mode: "pipeline",
        cursor: 0,
        stages: pipeline.stages.map((s) => ({
          ...s,
          kind: s.action === "preview.deploy" ? "preview" : s.action === "handoff" ? "handoff" : (TYPE_TO_KIND[r.agents[s.agent!]?.agentType ?? ""] ?? "custom"),
        })),
      };
    }
    const bp = r.factory.blueprint;
    if (bp) return { mode: "blueprint", cursor: 0, stages: [{ id: bp.entry, kind: "blueprint", agent: bp.staffing[bp.entry] }] };
    return { mode: "foreman", cursor: 0, stages: [{ id: "triage", kind: "triage", agent: this.agentFor(wi, "TRIAGE") }] };
  }

  /** After triage, the foreman picks the rest of the path. */
  private async foremanRoute(wi: Item): Promise<PlanStage[]> {
    // Plan mode: always plan first and wait for a person to approve the plan.
    const needsSpec = wi.mode === "plan" ? true : await this.needsSpec(wi);
    const stages: PlanStage[] = [];
    const spec = this.agentFor(wi, "SPEC") ?? (wi.mode === "plan" ? (this.agentFor(wi, "PLAN") ?? this.agentFor(wi, "IMPLEMENT") ?? this.agentFor(wi, "FOREMAN")) : undefined);
    if (needsSpec && spec) stages.push({ id: "spec", kind: "spec", agent: spec, gate: "spec-approval" });
    stages.push({ id: "build", kind: "build", agent: this.agentFor(wi, "IMPLEMENT") ?? this.agentFor(wi, "CUSTOM") ?? this.agentFor(wi, "FOREMAN")! });
    stages.push({ id: "verify", kind: "verify", agent: this.agentFor(wi, "VERIFY"), requires: ["ci_green"], on_fail: "build", max_loops: 3 });
    if (this.k.preview) stages.push({ id: "preview", kind: "preview", action: "preview.deploy", gate: "preview-acceptance" });
    const review = this.agentFor(wi, "REVIEW");
    if (review) stages.push({ id: "review", kind: "review", agent: review, advisory: true, on_fail: "build", max_loops: 2 });
    stages.push({ id: "handoff", kind: "handoff", action: "handoff" });
    return stages;
  }

  /** Skip the spec only with confidence above 0.85 either way; otherwise ask the foreman agent. */
  private async needsSpec(wi: Item): Promise<boolean> {
    const r = this.resolved(wi);
    const outcome = await runDecision(
      "foreman-routing",
      r.parsed.decisions["foreman-routing"] ?? BUILTIN_DECISIONS["foreman-routing"]!,
      { stage: "triage", kind: wi.triage?.kind, size: wi.triage?.size, has_spec: false, title: wi.title, body: wi.body },
      this.k.decide,
    );
    this.k.logDecision(outcome, { stage: "triage" }, { workItemId: wi.id });
    const p = typeof outcome.answers.needs_spec === "number" ? outcome.answers.needs_spec : undefined;
    if (p !== undefined && p >= 0.85) return true;
    if (p !== undefined && p <= 0.15) return false;
    const foreman = this.agentFor(wi, "FOREMAN");
    if (foreman) {
      const run = await this.agentRun(wi, foreman, "route", [
        `Decide the next stage for this work item after triage.`,
        `Triage: ${JSON.stringify(wi.triage)}`,
        `Answer with dispatch.stage "spec" if requirements are ambiguous or the change is large, otherwise "build".`,
      ].join("\n"), { push: false });
      const stage = (run.result?.dispatch as { stage?: string } | undefined)?.stage;
      if (stage) return stage === "spec";
    }
    return ["m", "l", "xl"].includes(wi.triage?.size ?? "m");
  }

  private context(wi: Item) {
    return { triage: wi.triage ?? {}, spec: wi.spec ?? {}, work_item: { title: wi.title, kind: wi.triage?.kind, size: wi.triage?.size, source: wi.source.provider }, loops: wi.loops };
  }

  private branch(wi: WorkItem) {
    return wi.branch ?? `kiln/${wi.id.replace(/^wi_/, "")}-${wi.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32)}`;
  }

  /** `since` skips people's messages before that conversation index (a spec retry starts from scratch). */
  private briefing(wi: Item, extra: string[] = [], since = 0): string {
    const lines = [`# ${wi.title}`, "", wi.body];
    if (wi.triage) lines.push("", `Triage: ${wi.triage.kind}, size ${wi.triage.size}. ${wi.triage.summary ?? ""}`);
    if (wi.spec) lines.push("", "Acceptance criteria:", ...wi.spec.criteria.map((c) => `- ${c}`));
    if (wi.review?.findings.length) lines.push("", "Review findings to address:", ...wi.review.findings.map((f) => `- ${f}`));
    const first = wi.conversation.findIndex((c) => c.role === "human");
    const humans = wi.conversation.filter((c, i) => c.role === "human" && i > first && i >= since);
    if (humans.length) lines.push("", "Messages from people:", ...humans.map((c) => `- ${c.from}: ${c.text}`));
    lines.push(...this.changeSetBrief(wi));
    return [...lines, ...extra].join("\n");
  }

  /** The repositories of a change set, as the agent sees them in its workspace (ADR-020). */
  private changeSetBrief(wi: Item): string[] {
    if (!this.changeSets(wi) || (wi.repos ?? []).length < 2) return [];
    const described = (key: string) => this.repoByKey(wi, key)?.description;
    return [
      "",
      "## Change set",
      "This change spans several repositories. Each is a git checkout in its own folder of the workspace, on the same branch.",
      'Change the ones marked "change"; read the others for context. If a "context" repository has to change too, change it: it joins the set.',
      "Run git per folder (`git -C <folder> ...`). Kiln pushes every changed repository and opens one linked pull request per repository; do not open pull requests yourself.",
      ...wi.repos!.map((r) => `- ${r.repo.split("/")[1]}/ (${r.repo}): ${r.role === "changed" ? "change" : "context"}${described(r.repo) ? ` — ${described(r.repo)}` : ""}`),
    ];
  }

  /** The task's budget: its own, capped by the factory's policies. */
  private itemBudget(wi: Item): number | undefined {
    const r = this.resolved(wi);
    const caps = [wi.budgetUsd, ...Object.values(r.parsed.policies).map((p) => p.maxUsdPerWorkItem)].filter((n): n is number => typeof n === "number");
    return caps.length ? Math.min(...caps) : undefined;
  }

  /** Throws when the task's or the factory's budget is spent. */
  private checkBudget(wi: Item) {
    const r = this.resolved(wi);
    const cap = this.itemBudget(wi);
    if (cap !== undefined && wi.costUsd >= cap) {
      throw new KilnError("budget_exceeded", `budget of $${cap} reached ($${wi.costUsd.toFixed(2)} spent)`);
    }
    const monthly = r.factory.budgets?.monthlyUsd;
    if (monthly !== undefined) this.k.runs.assertMonthlyBudget(wi.factory, monthly);
  }

  /** `silent`: the run's summary stays out of the conversation (the agent foreman speaks for itself). */
  private async agentRun(wi: Item, agent: string, stage: string, prompt: string, opts: { push?: boolean; collect?: Parameters<Kiln["runs"]["execute"]>[0]["collect"]; mode?: RunMode; model?: string; silent?: boolean } = {}): Promise<Run> {
    const r = this.resolved(wi);
    this.checkBudget(wi);
    const agentType = r.agents[agent]?.agentType;
    const mode = opts.mode ?? (wi.mode === "orchestrate" && (agentType === "FOREMAN" || agentType === "IMPLEMENT") ? "orchestrate" : undefined);
    const run = await this.k.runs.execute({
      factory: wi.factory,
      sha: wi.definitionSha,
      agent,
      stage,
      prompt,
      workItem: wi,
      branch: this.branch(wi),
      push: opts.push ?? true,
      collect: opts.collect,
      mode,
      overrides: opts.model ? { ...wi.execution, model: opts.model } : wi.execution,
      workItemBudgetUsd: this.itemBudget(wi),
    });
    const fresh = this.get(wi.id)!;
    this.countRun(fresh, run);
    // Infrastructure, not the agent: no message, no failure count; the stage tries again later.
    if (run.status === "error" && retriesAutomatically(run.error)) {
      this.save(fresh);
      Object.assign(wi, fresh);
      throw new TemporaryError(run.error!.message);
    }
    if (run.status === "cancelled" || run.status === "blocked" || run.status === "paused") {
      this.save(fresh);
      Object.assign(wi, fresh);
      const how = run.status === "cancelled" ? "cancelled" : run.status === "paused" ? "paused" : "interrupted";
      throw new StoppedError(`${agent} was stopped (${how}) in ${stage}. Retry or send a message to continue.`);
    }
    if (run.status === "succeeded") delete fresh.loops["temporary-errors"];
    if (!opts.silent) this.say(fresh, agent, "agent", run.summary || `${agent} ${run.status}`);
    this.save(fresh);
    Object.assign(wi, fresh);
    this.absorbProposals(wi, run, agent);
    return run;
  }

  /** A finished run's cost, branch and diff size go onto the work item (not saved). */
  private countRun(wi: Item, run: Run) {
    wi.costUsd += run.costUsd;
    wi.branch = this.branch(wi);
    const diff = run.result?.diffStat as { additions: number; deletions: number; files: number } | undefined;
    if (diff && wi.pr) {
      wi.pr.additions = (wi.pr.additions ?? 0) + diff.additions;
      wi.pr.deletions = (wi.pr.deletions ?? 0) + diff.deletions;
      wi.pr.changedFiles = Math.max(wi.pr.changedFiles ?? 0, diff.files);
      wi.pr.commits = (wi.pr.commits ?? 0) + 1;
    } else if (diff) {
      wi.pendingDiff = { additions: (wi.pendingDiff?.additions ?? 0) + diff.additions, deletions: (wi.pendingDiff?.deletions ?? 0) + diff.deletions, files: Math.max(wi.pendingDiff?.files ?? 0, diff.files) };
    }
  }

  /** Memories and definition changes an agent proposed; people review them. */
  private absorbProposals(wi: Item, run: Run, agent: string) {
    const memories = (run.result?.memories as { title: string; body: string; tags?: string[] }[] | undefined) ?? [];
    for (const m of memories) this.k.memories.propose(wi.factory, { ...m, author: agent, sourceRunId: run.id });
    // Agents may propose definition changes (prompts, skills, settings); people review them in the inbox.
    const change = run.result?.definitionChange as { title?: string; message?: string; files?: Record<string, string | null> } | undefined;
    if (change?.files && Object.keys(change.files).length) {
      try {
        this.k.definitionChanges.propose({ factory: wi.factory, title: change.title ?? `Definition change from ${agent}`, message: change.message ?? run.summary ?? "", files: change.files, by: `agent:${agent}`, runId: run.id, workItemId: wi.id });
      } catch (err) {
        this.say(wi, "kiln", "system", `Could not record the proposed definition change: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // ---- Agent foreman: turns that answer with actions, woken by events (see agent-foreman.ts) ----

  /** Record something the agent foreman should hear about and wake it. */
  private queue(workItemId: string, type: ForemanEvent["type"], text: string, runId?: string) {
    this.k.store.put<ForemanEvent>(C.foremanEvents, { id: newId("fev"), workItemId, at: this.k.clock.now().toISOString(), type, text, ...(runId ? { runId } : {}) });
    void this.advance(workItemId);
  }

  private isAgentMode(wi: Item) {
    return wi.plan?.mode === "agent";
  }

  /** Move only when the state machine allows it; the agent foreman picks agents in any order. */
  private moveIfAllowed(wi: Item, to: WorkItemState, reason: string): Item {
    return wi.state !== to && TRANSITIONS[wi.state].includes(to) ? this.move(wi, to, reason) : wi;
  }

  private async foremanTurn(wi: Item): Promise<StepResult> {
    const st = (wi.foreman ??= { turns: 0, idleTurns: 0, failedTurns: 0 });
    if (wi.blockedReason === "waiting for CI") {
      const checks = wi.branch ? await this.checksOfSet(wi) : { status: "success" as const, runs: [] };
      if (checks.status === "pending") return "wait";
      wi.blockedReason = undefined;
      this.save(wi);
      const failed = checks.runs.filter((r) => r.conclusion !== "success").map((r) => r.name);
      this.k.store.put<ForemanEvent>(C.foremanEvents, { id: newId("fev"), workItemId: wi.id, at: this.k.clock.now().toISOString(), type: "ci", text: checks.status === "failure" ? `CI failed: ${failed.join(", ")}` : "CI passed" });
    }
    const events = this.k.store.list<ForemanEvent>(C.foremanEvents, (e) => e.workItemId === wi.id).sort((a, b) => a.at.localeCompare(b.at));
    if (st.turns === 0 && !events.length) events.push({ id: "start", workItemId: wi.id, at: wi.createdAt, type: "start", text: "New task. Acknowledge it, write your checklist and start the work." });
    if (!events.length) return "wait";
    const max = this.resolved(wi).factory.foreman?.maxTurns ?? 60;
    if (st.turns >= max) {
      this.park(wi.id, `the foreman took ${st.turns} turns without finishing`);
      await this.k.gates.open({ workItem: wi, kind: "question", name: "foreman-stuck", title: `The foreman needs help with "${wi.title}"`, question: `It took ${st.turns} turns without finishing. Reply with guidance, or reject to stop.` });
      return "wait";
    }
    // Absorbed once: after a failed turn the events stay queued, and the run's cost must not count twice.
    for (const e of events) {
      if (e.type !== "run_finished" || !e.runId || e.absorbed) continue;
      await this.absorbRun(wi, e.runId);
      this.k.store.put<ForemanEvent>(C.foremanEvents, { ...e, absorbed: true });
    }
    // A run finished in this process, CI finished or a person moved the task on after the last restart: a restart
    // from here on counts afresh (ADR-025). Done here, under the per-item lock, so a concurrent save cannot undo it.
    const sinceRestart = events.slice(events.findLastIndex((e) => e.type === "restarted") + 1);
    if (wi.restarts && sinceRestart.some((e) => RESTART_RESETS.includes(e.type))) wi.restarts = undefined;
    st.turns += 1;
    if (wi.state === "received") wi = this.move(wi, "triaging", "the foreman is on it");
    this.save(wi);
    const r = this.resolved(wi);
    const agents = Object.values(r.agents)
      .filter((a) => a.agentType !== "FOREMAN")
      .map((a) => ({ name: a.name, agentType: a.agentType, description: a.description }));
    const runs = this.k.runs.list({ workItemId: wi.id }).filter((x) => x.stage !== "foreman");
    const prompt = foremanPrompt({ wi, runs, gates: this.k.gates.list({ workItemId: wi.id }), events, agents });
    const run = await this.agentRun(wi, this.agentFor(wi, "FOREMAN")!, "foreman", prompt, { push: false, silent: true });
    const parsed = run.status === "succeeded" ? parseActions(run.result) : { ok: false as const, error: run.summary ?? run.status };
    if (!parsed.ok) {
      wi.foreman!.failedTurns += 1;
      this.save(wi);
      if (wi.foreman!.failedTurns >= 2) {
        this.park(wi.id, `the foreman could not finish its turn: ${parsed.error}`);
        return "wait";
      }
      // The events stay queued for the next try; tell the foreman what went wrong.
      this.queue(wi.id, "error", `Your last turn did not produce valid actions: ${parsed.error}`);
      return "wait";
    }
    for (const e of events) this.k.store.delete(C.foremanEvents, e.id);
    wi.foreman!.failedTurns = 0;
    return this.applyActions(wi, parsed.actions);
  }

  /** A finished agent run: its cost, typed result and pull request land on the work item. */
  private async absorbRun(wi: Item, runId: string) {
    const run = this.k.runs.get(runId);
    if (!run) return;
    this.countRun(wi, run);
    this.absorbProposals(wi, run, run.agent);
    const type = this.resolved(wi).agents[run.agent]?.agentType;
    const res = (run.result ?? {}) as Record<string, unknown>;
    if (type === "TRIAGE" && run.status === "succeeded") {
      wi.triage = { kind: String(res.kind ?? "feature"), size: String(res.size ?? "m"), summary: res.summary as string | undefined, duplicateOf: res.duplicateOf as string | undefined, confidence: 0.9 };
      await this.chooseRepo(wi, Array.isArray(res.repos) && res.repos.length ? (res.repos as string[]) : (res.repo as string | undefined));
    }
    if (type === "SPEC" && run.status === "succeeded") wi.spec = specFrom(wi, res as SpecResult, run);
    if (type === "REVIEW" && run.status === "succeeded") wi.review = { verdict: String(res.verdict ?? "accepted"), findings: (res.findings as string[] | undefined) ?? [], reviewers: wi.review?.reviewers ?? [] };
    this.save(wi);
    if ((type === "IMPLEMENT" || type === "CUSTOM" || type === "SPEC") && this.hasBranch(wi)) {
      const hadPr = Boolean(wi.pr);
      const pr = await this.ensurePullRequest(wi, type === "SPEC" && !wi.pr);
      if (pr) this.k.runs.addArtifact(run.id, { kind: "pr", name: `${pr.repo}#${pr.number}${hadPr ? " (updated)" : ""}`, url: pr.url });
    }
  }

  /** Start an agent for the foreman; its end comes back as an event. `from` continues an earlier run. */
  private dispatch(wi: Item, d: { agent: string; brief: string; stage?: string; title?: string }, from?: Run) {
    const agent = this.resolved(wi).agents[d.agent];
    if (!agent || agent.agentType === "FOREMAN") throw new KilnError("invalid_request", `there is no agent named ${d.agent} to dispatch`);
    this.checkBudget(wi);
    const writes = ["IMPLEMENT", "SPEC", "CUSTOM"].includes(agent.agentType);
    const stage = d.stage ?? from?.stage ?? agent.agentType.toLowerCase();
    const input = {
      factory: wi.factory,
      sha: wi.definitionSha,
      agent: d.agent,
      stage,
      prompt: d.brief,
      workItem: wi,
      branch: this.branch(wi),
      push: writes,
      overrides: wi.execution,
      workItemBudgetUsd: this.itemBudget(wi),
      ...(d.title ? { title: d.title } : {}),
      ...(from ? { continuationOf: from.id } : {}),
    };
    // A temporary platform error is not news for the foreman: run it again after a pause, quietly.
    const attempt = async (n: number): Promise<Run> => {
      const run = await this.k.runs.execute(input);
      const wait = (this.k.options.stageRetryDelaysMs ?? STAGE_RETRY_MS)[n];
      if (run.status !== "error" || !retriesAutomatically(run.error) || wait === undefined) return run;
      await new Promise((r) => setTimeout(r, wait));
      return attempt(n + 1);
    };
    void attempt(0)
      .then((run) => this.queue(wi.id, "run_finished", `${run.agent} (${run.id}, ${stage}) ${run.status}${run.summary ? `: ${run.summary}` : ""}`, run.id))
      .catch((err) => this.queue(wi.id, "error", `${d.agent} could not run: ${err instanceof Error ? err.message : String(err)}`));
    const to: WorkItemState = writes ? (agent.agentType === "SPEC" ? "planning" : "building") : agent.agentType === "TRIAGE" ? "triaging" : "reviewing";
    return this.moveIfAllowed(wi, to, `${d.agent} started`);
  }

  private async applyActions(wi: Item, a: ForemanActions): Promise<StepResult> {
    const id = wi.id;
    if (a.tasks) {
      // Newly finished items get a line in the conversation, as in "Completed Triage the request (1/4)".
      const before = new Set((wi.tasks ?? []).filter((t) => t.status === "done").map((t) => t.title));
      a.tasks.forEach((t, i) => {
        if (t.status === "done" && !before.has(t.title)) this.say(wi, "foreman", "system", `Completed ${t.title} (${i + 1}/${a.tasks!.length})`);
      });
      wi.tasks = a.tasks;
    }
    this.save(wi);
    for (const text of [a.say ?? []].flat().filter((t) => t.trim())) await this.k.notify(wi, text);
    wi = this.get(id)!;
    const problems: string[] = [];
    const attempt = async (what: string, fn: () => unknown) => {
      try {
        await fn();
      } catch (err) {
        problems.push(`${what}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    for (const d of a.dispatch ?? []) await attempt(`dispatch ${d.agent}`, () => (wi = this.dispatch(wi, d)));
    for (const f of a.followUp ?? []) {
      await attempt(`followUp ${f.runId}`, () => {
        const prev = this.k.runs.get(f.runId);
        if (!prev || prev.workItemId !== id) throw new KilnError("invalid_request", `run ${f.runId} is not part of this task`);
        const prompt = [prev.startState.prompt, "", "## What you reported", prev.summary ?? prev.status, "", "## Follow-up from the foreman", f.message].join("\n");
        wi = this.dispatch(wi, { agent: prev.agent, brief: prompt, stage: prev.stage, title: prev.title }, prev);
      });
    }
    if (a.ask) {
      const q = a.ask;
      await attempt("ask", () =>
        this.k.gates.open({
          workItem: wi,
          kind: "question",
          name: "foreman-question",
          title: q.question.length > 120 ? `${q.question.slice(0, 117)}…` : q.question,
          question: q.question,
          ...(q.options?.length ? { questions: [{ id: "q1", question: q.question, type: "single_select" as const, options: q.options }] } : {}),
        }),
      );
    }
    if (a.approveSpec) {
      await attempt("approveSpec", async () => {
        if (!wi.spec) throw new KilnError("conflict", "there is no spec yet; dispatch the spec agent first");
        const spec = wi.spec;
        wi = this.moveIfAllowed(wi, "awaiting_spec", "spec ready for approval");
        await this.k.gates.open({
          workItem: wi,
          kind: "spec",
          name: "spec-approval",
          def: this.gateDef(wi, "spec-approval"),
          title: `Approve the spec for "${wi.title}"`,
          question: [...specOverview(spec), ...spec.criteria.map((c) => `- ${c}`), ...section("Out of scope", spec.outOfScope), ...section("Risks and trade-offs", spec.risks)].join("\n"),
          evidence: wi.pr ? [{ label: "Spec PR", url: wi.pr.url }] : [],
        });
      });
    }
    if (a.waitForCi) {
      if (wi.branch && wi.pr) {
        wi = this.moveIfAllowed(wi, "building", "waiting for CI");
        wi.blockedReason = "waiting for CI";
        this.save(wi);
      } else problems.push("waitForCi: there is no pull request to wait on");
    }
    if (a.handOff) await attempt("handOff", () => this.handoff(wi, typeof a.handOff === "object" ? a.handOff.summary : undefined));
    else if (a.finish !== undefined) await attempt("finish", () => this.finishWithoutChanges(wi, a.finish));
    wi = this.get(id)!;
    const live = this.k.runs.list({ workItemId: id }).some((x) => x.status === "running" && x.stage !== "foreman");
    const asked = this.k.gates.list({ workItemId: id, state: "open" }).length > 0;
    if (problems.length) {
      this.queue(id, "error", problems.join("\n"));
      return "wait";
    }
    if (movesWork(a) || live || asked || !isActive(wi.state)) {
      wi.foreman!.idleTurns = 0;
      this.save(wi);
      return "wait";
    }
    wi.foreman!.idleTurns += 1;
    this.save(wi);
    if (wi.foreman!.idleTurns >= 2) {
      this.park(id, "the foreman stopped without a next step");
      return "wait";
    }
    this.queue(id, "nudge", "Nothing is running and nobody was asked anything. Pick the next step: dispatch, followUp, ask, approveSpec, waitForCi, handOff or finish.");
    return "wait";
  }

  private async step(wi: Item): Promise<StepResult> {
    if (!wi.plan && this.resolved(wi).factory.foreman?.mode === "agent" && !wi.pipeline && this.agentFor(wi, "FOREMAN")) {
      wi.plan = { mode: "agent", cursor: 0, stages: [] };
      this.save(wi);
    }
    if (wi.plan?.mode === "agent") return this.foremanTurn(wi);
    if (wi.plan?.mode === "session") return this.sessionTurn(wi);
    // Waiting at a gate: nothing to do until it is decided.
    const waitingOn = wi.state === "awaiting_spec" ? "spec" : wi.state === "awaiting_preview" ? "preview" : undefined;
    if (waitingOn && this.k.gates.list({ workItemId: wi.id, state: "open" }).some((g) => g.kind === waitingOn)) return "wait";
    if (!wi.plan) {
      wi.plan = this.initialPlan(wi);
      this.save(wi);
    }
    const plan = wi.plan;
    const stage = plan.stages[plan.cursor];
    if (!stage) return "done";
    if (stage.skip_if && evalBool(stage.skip_if, this.context(wi))) {
      this.say(wi, "foreman", "foreman", `Skipping ${stage.id}: ${stage.skip_if}`);
      plan.cursor += 1;
      this.save(wi);
      return "continue";
    }
    wi.stage = stage.id;
    switch (stage.kind) {
      case "triage":
        return this.triage(wi, stage);
      case "spec":
        return this.spec(wi, stage);
      case "build":
      case "custom":
        return this.build(wi, stage);
      case "verify":
        return this.verify(wi, stage);
      case "preview":
        return this.previewStage(wi, stage);
      case "review":
        return this.review(wi, stage);
      case "handoff":
        return this.handoff(wi);
      case "blueprint":
        return this.blueprintStage(wi, stage);
    }
  }

  /**
   * One stage of the factory's blueprint: the staffed agent runs the stage prompt, then the
   * first edge out of the stage whose condition holds picks the next stage. The agent may name
   * it (`result.next`); otherwise the foreman decides; with no edge that holds the work ends.
   */
  private async blueprintStage(wi: Item, stage: PlanStage): Promise<StepResult> {
    const bp = this.resolved(wi).factory.blueprint;
    const def = bp?.stages[stage.id];
    if (!bp || !def || !stage.agent) {
      this.park(wi.id, `blueprint stage ${stage.id} is not defined`);
      return "wait";
    }
    const visits = (wi.loops[`bp:${stage.id}`] ?? 0) + 1;
    wi.loops[`bp:${stage.id}`] = visits;
    // Saved now: the stage's run refetches the item, and an unsaved count would never reach the limit.
    this.save(wi);
    if (visits > 5) {
      this.park(wi.id, `blueprint stage ${stage.id} ran ${visits - 1} times without finishing`);
      return "wait";
    }
    if (wi.state !== "building") wi = this.move(wi, "building", `${stage.id} started`);
    const edges = Object.entries(bp.edges).filter(([, e]) => e.from === stage.id);
    const run = await this.agentRun(
      wi,
      stage.agent,
      stage.id,
      this.briefing(wi, [
        "",
        `## Stage: ${stage.id}`,
        def.prompt,
        ...(def.inputs ? ["", `Inputs: ${def.inputs}`] : []),
        ...(def.outputs ? ["", `Report back: ${def.outputs}`] : []),
        ...(edges.length ? ["", "When you finish, set `next` in .kiln/result.json to the edge that holds, or \"end\":", ...edges.map(([name, e]) => `- ${name} → ${e.to}: ${e.when}`)] : []),
      ]),
    );
    if (run.status !== "succeeded") {
      this.park(wi.id, `${stage.agent} failed in blueprint stage ${stage.id}: ${run.summary ?? run.status}`);
      await this.k.gates.open({ workItem: wi, kind: "question", name: `${stage.id}-failed`, title: `${stage.agent} could not finish ${stage.id} for "${wi.title}"`, question: run.summary });
      return "wait";
    }
    const pr = await this.ensurePullRequest(wi, false);
    if (pr) this.k.runs.addArtifact(run.id, { kind: "pr", name: `${pr.repo}#${pr.number}`, url: pr.url });
    let next = typeof run.result?.next === "string" ? run.result.next : undefined;
    if (next === undefined && edges.length > 1 && bp.staffing.foreman) {
      const choice = await this.agentRun(wi, bp.staffing.foreman, "route", [`Stage ${stage.id} finished: ${run.summary ?? ""}`, `Result: ${JSON.stringify(run.result ?? {})}`, "Pick the edge whose condition holds and answer with dispatch.edge (or \"end\"):", ...edges.map(([name, e]) => `- ${name} → ${e.to}: ${e.when}`)].join("\n"), { push: false });
      const d = choice.result?.dispatch as { edge?: string; stage?: string } | undefined;
      next = d?.edge ?? d?.stage;
    }
    if (next === undefined && edges.length === 1) next = edges[0]![0];
    const edge = edges.find(([name, e]) => name === next || e.to === next);
    if (edge) {
      const to = edge[1].to;
      this.say(wi, "foreman", "foreman", `${stage.id} done; ${edge[0]} → ${to}.`);
      wi.plan!.stages.splice(wi.plan!.cursor + 1, 0, { id: to, kind: "blueprint", agent: bp.staffing[to] });
      return this.nextStage(wi);
    }
    this.say(wi, "foreman", "foreman", `${stage.id} done; the blueprint ends here.`);
    if (wi.pr) {
      wi.plan!.stages.splice(wi.plan!.cursor + 1, 0, { id: "handoff", kind: "handoff", action: "handoff" });
      return this.nextStage(wi);
    }
    return this.finishWithoutChanges(wi, run.summary);
  }

  private lastSummary(wi: Item): string | undefined {
    return this.k.runs.list({ workItemId: wi.id }).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).find((r) => r.summary)?.summary;
  }

  /** The agents answered or checked something without changing code: no pull request, the requester confirms it is done. */
  private async finishWithoutChanges(wi: Item, summary: string | undefined): Promise<StepResult> {
    // Stopped or cancelled while the agent worked: leave it that way.
    if (!isActive(this.get(wi.id)?.state ?? wi.state)) return "wait";
    this.save(wi);
    this.move(wi, "handed_off", "finished without code changes");
    await this.k.gates.open({ workItem: wi, kind: "merge", name: "merge", title: `Confirm "${wi.title}" is done`, question: `Finished without code changes, so there is no pull request.\n${summary ?? ""}\nApprove to close the task, or request changes to continue.` });
    return "done";
  }

  private nextStage(wi: Item): StepResult {
    const done = wi.plan!.stages[wi.plan!.cursor];
    wi.plan!.cursor += 1;
    if (done) this.stageUpdate(wi, done, wi.plan!.stages[wi.plan!.cursor]);
    this.save(wi);
    return "continue";
  }

  /** The foreman's short update when a stage finishes; the agent's own summary is already in the conversation. */
  private stageUpdate(wi: Item, done: PlanStage, next: PlanStage | undefined) {
    this.say(wi, "foreman", "foreman", `${stageLabel(done)} done.${next ? ` Next: ${stageLabel(next)}.` : ""}`);
  }

  /** Loop back to an earlier stage (on_fail), bounded by max_loops. */
  private loopBack(wi: Item, stage: PlanStage, reason: string): StepResult {
    const target = stage.on_fail;
    const count = (wi.loops[stage.id] ?? 0) + 1;
    wi.loops[stage.id] = count;
    const max = stage.max_loops ?? 3;
    const idx = target ? wi.plan!.stages.findIndex((s) => s.id === target) : -1;
    if (idx < 0 || count > max) {
      this.say(wi, "foreman", "foreman", `${stage.id} failed ${count} time(s): ${reason}`);
      this.save(wi);
      void this.k.gates.open({ workItem: wi, kind: "question", name: `${stage.id}-stuck`, title: `${stage.id} keeps failing on "${wi.title}"`, question: `${reason}\nReply with guidance, or reject to stop.` });
      this.park(wi.id, `${stage.id} failed after ${count} attempt(s): ${reason}`);
      return "wait";
    }
    this.say(wi, "foreman", "foreman", `${stage.id} did not pass (${reason}); back to ${target} (${count}/${max}).`);
    wi.plan!.cursor = idx;
    this.save(wi);
    if (wi.state !== "building") this.move(wi, "building", reason);
    return "continue";
  }

  private async triage(wi: Item, stage: PlanStage): Promise<StepResult> {
    wi = this.move(wi, "triaging", "triage started");
    const r = this.resolved(wi);
    const recent = this.k.tracker ? (await this.k.tracker.listRecent(20).catch(() => [])).map((i) => `${i.key}: ${i.title}`) : [];
    const outcome = await runDecision("triage", r.parsed.decisions.triage ?? BUILTIN_DECISIONS.triage!, { title: wi.title, body: wi.body, recent_titles: recent }, this.k.decide);
    this.k.logDecision(outcome, { title: wi.title }, { workItemId: wi.id });
    const kind = top(outcome.answers.kind);
    const size = top(outcome.answers.size);
    const repos = r.factory.repositories;
    let agentRepo: string | string[] | undefined;
    // fast_path: false makes a confident decision no reason to skip the stage's agent.
    const fastPath = stage.fast_path !== false || !stage.agent;
    if (fastPath && kind && size && kind.p >= 0.6 && size.p >= 0.6) {
      wi.triage = { kind: kind.option, size: size.option, confidence: Math.min(kind.p, size.p) };
    } else if (stage.agent) {
      const open = this.list({ factory: wi.factory })
        .filter((w) => w.id !== wi.id && isActive(w.state) && !w.deletedAt && !w.duplicateOf && !sameSchedule(wi, w))
        .slice(0, 30)
        .map((w) => `- ${w.id}: ${w.title}${w.trackerKey ? ` (${w.trackerKey})` : ""}${excerpt(w.body)}`);
      const run = await this.agentRun(
        wi,
        stage.agent,
        "triage",
        this.briefing(wi, [
          "",
          "Triage this request: classify kind and size, look for duplicates, and summarize the cause or scope.",
          ...(open.length
            ? [
                "",
                "Open tasks in this factory. If this request is the same incident or work as one of them, set duplicateOf to that task id.",
                "A similar title is not enough: read the task (get_task) and compare what both ask for. If you cannot read it, or they ask for different things, leave duplicateOf unset.",
                "Scheduled tasks repeat on purpose: a new run of a schedule is never a duplicate of its earlier runs.",
                ...open,
              ]
            : []),
          ...(repos.length > 1
            ? this.changeSets(wi)
              ? ["", "Set repos to every repository (owner/name) this request needs to change, most important first:", ...repos.map((x) => `- ${x.owner}/${x.name}${x.description ? `: ${x.description}` : ""}`)]
              : ["", "Set repo to the repository (owner/name) this request belongs to:", ...repos.map((x) => `- ${x.owner}/${x.name}${x.description ? `: ${x.description}` : ""}`)]
            : []),
        ]),
        { push: false },
      );
      const res = (run.result ?? {}) as { kind?: string; size?: string; summary?: string; duplicateOf?: string; repo?: string; repos?: string[] };
      agentRepo = Array.isArray(res.repos) && res.repos.length ? res.repos : res.repo;
      wi.triage = { kind: res.kind ?? kind?.option ?? "feature", size: res.size ?? size?.option ?? "m", summary: res.summary, duplicateOf: res.duplicateOf, confidence: 0.9 };
    } else {
      wi.triage = { kind: kind?.option ?? "feature", size: size?.option ?? "m", confidence: Math.min(kind?.p ?? 0, size?.p ?? 0) };
    }
    // Triage found an open task for the same incident: fold this one into it.
    const dupOf = wi.triage.duplicateOf;
    const target = dupOf ? this.list({ factory: wi.factory }).find((w) => w.id !== wi.id && (w.id === dupOf || (w.trackerKey && w.trackerKey === dupOf)) && isActive(w.state) && !w.deletedAt && !w.duplicateOf && !sameSchedule(wi, w)) : undefined;
    // A new run of a schedule repeats its earlier runs on purpose: not a duplicate.
    if (dupOf && !target && this.list({ factory: wi.factory }).some((w) => w.id === dupOf && sameSchedule(wi, w))) wi.triage.duplicateOf = undefined;
    if (target && this.k.dedupe.config(wi.factory).enabled) {
      this.save(wi);
      await this.foldInto(wi.id, target.id);
      return "done";
    }
    if ((outcome.action === "duplicate" && wi.source.provider !== "schedule") || wi.triage.duplicateOf) {
      this.say(wi, "foreman", "foreman", `This may duplicate ${wi.triage.duplicateOf ?? "a recent issue"}; continuing unless told otherwise.`);
    }
    await this.chooseRepo(wi, agentRepo);
    if (wi.plan!.mode === "foreman") wi.plan!.stages.push(...(await this.foremanRoute(wi)));
    this.say(wi, "foreman", "foreman", `Triaged as ${wi.triage.kind}, size ${wi.triage.size}. Path: ${wi.plan!.stages.slice(1).map((s) => s.id).join(" → ")}.`);
    return this.nextStage(wi);
  }

  /** In a factory with several repositories, the one this work item belongs to: the triage agent's pick, else a typed decision. */
  private async chooseRepo(wi: Item, agentPick?: string | string[]) {
    const repos = this.resolved(wi).factory.repositories;
    if (repos.length < 2 || wi.repo) return;
    if (this.changeSets(wi)) return this.chooseRepos(wi, Array.isArray(agentPick) ? agentPick : agentPick ? [agentPick] : []);
    if (Array.isArray(agentPick)) agentPick = agentPick[0];
    const keys = repos.map((x) => `${x.owner}/${x.name}`);
    let pick = agentPick ? keys.find((k) => k.toLowerCase() === agentPick.toLowerCase()) : undefined;
    if (!pick) {
      const described = repos.map((x) => `${x.owner}/${x.name}${x.description ? `: ${x.description}` : ""}`);
      const outcome = await runDecision("repository", repositoryDecision(keys), { title: wi.title, body: wi.body, repositories: described }, this.k.decide);
      this.k.logDecision(outcome, { title: wi.title }, { workItemId: wi.id });
      const best = top(outcome.answers.repository);
      if (best && best.p >= 0.6) pick = best.option;
    }
    setRepos(wi, [{ repo: pick ?? keys[0]!, role: "changed" }]);
    this.say(wi, "foreman", "foreman", pick ? `Working in ${wi.repo}.` : `Could not tell which repository this belongs to; working in ${wi.repo}.`);
  }

  /** Whether a work item may change several repositories (ADR-020): the factory has a stack, or opts in. */
  private changeSets(wi: Item): boolean {
    const r = this.resolved(wi);
    // A session (ADR-021) works in every repository its routing picked.
    if (this.isSession(wi) && (wi.repos?.length ?? 0) > 1) return true;
    return r.factory.repositories.length > 1 && (r.factory.change_sets === true || Boolean(r.parsed.stack));
  }

  /**
   * The change set: the triage agent's repositories, else a `repositories` decision with one
   * yes/no question per repository. An answer between 0.4 and 0.6 is unclear: the foreman asks.
   * Every other repository of the factory is cloned for context.
   */
  private async chooseRepos(wi: Item, agentPicks: string[]) {
    const repos = this.resolved(wi).factory.repositories;
    const keys = repos.map((x) => `${x.owner}/${x.name}`);
    let picks = agentPicks.map((a) => keys.find((k) => k.toLowerCase() === a.toLowerCase())).filter((k): k is string => Boolean(k));
    let unclear: string[] = [];
    if (!picks.length) {
      const described = repos.map((x) => `${x.owner}/${x.name}${x.description ? `: ${x.description}` : ""}`);
      const outcome = await runDecision("repositories", repositoriesDecision(keys), { title: wi.title, body: wi.body, repositories: described }, this.k.decide);
      this.k.logDecision(outcome, { title: wi.title }, { workItemId: wi.id });
      const p = (k: string) => Number(outcome.answers[repoQuestion(k)] ?? 0);
      picks = keys.filter((k) => p(k) >= 0.6);
      unclear = keys.filter((k) => p(k) > 0.4 && p(k) < 0.6);
      if (!picks.length) picks = [...unclear.slice(0, 1)];
    }
    const changed = picks.length ? picks : [keys[0]!];
    setRepos(wi, [...changed.map((repo) => ({ repo, role: "changed" as const })), ...keys.map((repo) => ({ repo, role: "context" as const }))]);
    this.say(wi, "foreman", "foreman", picks.length ? `Working in ${changed.join(", ")}.` : `Could not tell which repositories this needs; working in ${changed[0]}.`);
    if (unclear.length || !picks.length) {
      await this.k.gates.open({
        workItem: wi,
        kind: "question",
        name: "repositories",
        title: `Which repositories does "${wi.title}" change?`,
        question: `I picked ${changed.join(", ")}. Pick every repository this change needs.`,
        questions: [{ id: "repositories", question: "Repositories this change needs", type: "multi_select", options: keys }],
      });
    }
  }

  /** CI across every pull request of the change set: failure if any failed, pending if any is still running. */
  private async checksOfSet(wi: Item): Promise<{ status: "success" | "failure" | "pending"; runs: { name: string; conclusion?: string | null }[] }> {
    const runs: { name: string; conclusion?: string | null }[] = [];
    let status: "success" | "failure" | "pending" = "success";
    const repos = changedRepos(wi);
    for (const key of repos.length ? repos : [`${this.repoOf(wi).owner}/${this.repoOf(wi).name}`]) {
      const repo = this.repoByKey(wi, key);
      if (!repo || (repos.length > 1 && !prFor(wi, key))) continue;
      const c = await this.forgeOf(repo).checks(repo, wi.branch!);
      runs.push(...c.runs.map((r) => ({ ...r, name: repos.length > 1 ? `${key}: ${r.name}` : r.name })));
      if (c.status === "failure") status = "failure";
      else if (c.status === "pending" && status !== "failure") status = "pending";
    }
    return { status, runs };
  }

  /** The forge a repository lives on (GitLab, Azure DevOps …), else the default forge. */
  private forgeOf(repo: RepoRef) {
    return this.k.integrations.forgeFor(repo);
  }

  private repoByKey(wi: Item, key: string) {
    return this.resolved(wi).factory.repositories.find((x) => `${x.owner}/${x.name}`.toLowerCase() === key.toLowerCase());
  }

  /** The repository a work item works in: the one triage picked, else the factory's first. */
  private repoOf(wi: Item) {
    const repos = this.resolved(wi).factory.repositories;
    return repos.find((x) => `${x.owner}/${x.name}` === wi.repo) ?? repos[0]!;
  }

  /** The spec agent could not finish: try once more, then park and ask a person, instead of asking them to approve an empty spec. */
  private async specFailed(wi: Item, stage: PlanStage, run: Run): Promise<StepResult> {
    wi.loops["spec-errors"] = (wi.loops["spec-errors"] ?? 0) + 1;
    this.save(wi);
    if (wi.loops["spec-errors"]! < 2) return "continue";
    this.park(wi.id, `${stage.agent} could not write the spec: ${run.summary ?? run.status}`);
    await this.k.gates.open({ workItem: wi, kind: "question", name: "spec-failed", title: `${stage.agent} could not write the spec for "${wi.title}"`, question: run.summary });
    return "wait";
  }

  private async spec(wi: Item, stage: PlanStage): Promise<StepResult> {
    const approved = this.k.gates.list({ workItemId: wi.id }).find((g) => g.name === (stage.gate ?? "spec-approval") && g.state === "approved");
    if (approved && wi.spec) return this.nextStage(wi);
    wi = this.move(wi, "planning", "writing the spec");
    const feedback = this.k.gates
      .list({ workItemId: wi.id })
      .filter((g) => g.kind === "spec" && g.state === "rejected" && g.answer && !wi.specRetry?.ignoreGates.includes(g.id))
      .map((g) => `Requested changes: ${g.answer}`);
    const model = wi.specRetry?.model;
    const planOnly = this.resolved(wi).agents[stage.agent!]?.agentType !== "SPEC";
    let run = await this.agentRun(
      wi,
      stage.agent!,
      "spec",
      this.briefing(wi, ["", planOnly ? "Write the plan for this change." : SPEC_BRIEF, ...feedback], wi.specRetry?.messagesFrom),
      planOnly ? { mode: "plan", push: false, model } : { model },
    );
    if (run.status !== "succeeded") return this.specFailed(wi, stage, run);
    let res = (run.result ?? {}) as SpecResult;
    const failing = await this.checkCriteria(wi, res.criteria ?? []);
    if (failing.length && (wi.loops.spec ?? 0) < 1 && !planOnly) {
      wi.loops.spec = (wi.loops.spec ?? 0) + 1;
      this.save(wi);
      run = await this.agentRun(wi, stage.agent!, "spec", this.briefing(wi, ["", "These acceptance criteria are not testable or are ambiguous; rewrite them:", ...failing.map((c) => `- ${c}`)], wi.specRetry?.messagesFrom), { model });
      if (run.status !== "succeeded") return this.specFailed(wi, stage, run);
      res = (run.result ?? res) as typeof res;
    }
    wi.spec = specFrom(wi, res, run);
    if (wi.specRetry) delete wi.specRetry.model;
    const stillFailing = await this.checkCriteria(wi, wi.spec.criteria);
    const pr = await this.ensurePullRequest(wi, true);
    if (pr) this.k.runs.addArtifact(run.id, { kind: "pr", name: `${pr.repo}#${pr.number} (draft)`, url: pr.url });
    this.save(wi);
    if (!stage.gate) return this.nextStage(wi);
    this.move(wi, "awaiting_spec", "spec ready for approval");
    await this.k.gates.open({
      workItem: wi,
      kind: "spec",
      name: stage.gate,
      def: this.gateDef(wi, stage.gate),
      title: planOnly ? `Approve the plan for "${wi.title}"` : `Approve the spec for "${wi.title}"`,
      runId: planOnly ? run.id : undefined,
      question: [
        ...(res.plan ? [res.plan] : []),
        ...specOverview(wi.spec),
        ...wi.spec.criteria.map((c) => `- ${c}`),
        ...section("Out of scope", wi.spec.outOfScope),
        ...section("Risks and trade-offs", wi.spec.risks),
        ...(wi.spec.openQuestions.length ? ["Open questions:", ...wi.spec.openQuestions.map((q) => `- ${q}`)] : []),
        ...(stillFailing.length ? ["Not yet testable:", ...stillFailing.map((c) => `- ${c}`)] : []),
        "",
        `Written by ${stage.agent}${run.model ? ` (${run.model})` : ""}`,
      ].join("\n"),
      evidence: pr ? [{ label: "Spec PR", url: pr.url }] : [],
    });
    return "wait";
  }

  private async checkCriteria(wi: Item, criteria: string[]): Promise<string[]> {
    const def = this.resolved(wi).parsed.decisions["spec-check"] ?? BUILTIN_DECISIONS["spec-check"]!;
    const failing: string[] = [];
    for (const criterion of criteria) {
      const o = await runDecision("spec-check", def, { criterion }, this.k.decide);
      this.k.logDecision(o, { criterion }, { workItemId: wi.id });
      if (o.action === "reject") failing.push(criterion);
    }
    return failing;
  }

  /** Screenshots and videos the work item's runs saved (computer use, Playwright), linked from the pull request. */
  private evidenceLines(wi: Item): string[] {
    const media = this.evidenceMedia(wi);
    if (!media.length) return [];
    const shown = (a: Artifact) => (a.kind === "image" ? wi.evidenceUrls?.[a.key!] : undefined);
    const link = (a: Artifact) => `- ${a.kind === "video" ? "Video" : "Screenshot"}: [${a.name}](${this.k.link(`/files/${a.key}`)})`;
    const inline = media.filter(shown);
    // A before and after pair, named as the review page pairs them, goes side by side.
    const before = inline.find((a) => /before/i.test(a.name));
    const after = before ? inline.find((a) => a !== before && a.name.toLowerCase() === before.name.toLowerCase().replace("before", "after")) : undefined;
    const pair = before && after ? ["", "| Before | After |", "| --- | --- |", `| ![${before.name}](${shown(before)}) | ![${after.name}](${shown(after)}) |`] : [];
    const single = inline.filter((a) => !(pair.length && (a === before || a === after))).flatMap((a) => ["", `![${a.name}](${shown(a)})`]);
    const links = media.filter((a) => !shown(a)).map(link);
    return ["", "## Evidence", ...pair, ...single, ...(links.length && (pair.length || single.length) ? [""] : []), ...links];
  }

  /** The images and videos the task's runs saved. A kept sandbox hands the same file to every turn: the newest of a name counts. */
  private evidenceMedia(wi: Item): Artifact[] {
    const media = this.k.runs
      .list({ workItemId: wi.id })
      .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      .flatMap((r) => r.artifacts)
      .filter((a) => (a.kind === "image" || a.kind === "video") && a.key);
    return media.filter((a, i) => media.findLastIndex((b) => b.name === a.name) === i);
  }

  /**
   * Puts the task's screenshots where the code host can show them: on the `kiln/evidence` branch of the pull
   * request's repository, each once. A forge that cannot, a large file or a failed upload keeps the link to Kiln.
   */
  private async publishEvidence(wi: Item, repo: RepoRef | undefined) {
    const forge = repo ? this.forgeOf(repo) : undefined;
    if (!repo || !forge?.publishFiles) return;
    const fresh = this.evidenceMedia(wi)
      .filter((a) => a.kind === "image" && !wi.evidenceUrls?.[a.key!])
      .slice(0, EVIDENCE_MAX_FILES - Object.keys(wi.evidenceUrls ?? {}).length);
    const files: { key: string; path: string; content: Uint8Array }[] = [];
    // The same picture from an earlier turn (same name and size) is already there: its address is reused.
    const earlier = this.k.runs.list({ workItemId: wi.id }).flatMap((r) => r.artifacts);
    const reused: Record<string, string> = {};
    for (const a of fresh) {
      const twin = earlier.find((b) => b.key && b.key !== a.key && b.name === a.name && b.size === a.size && wi.evidenceUrls?.[b.key]);
      if (twin) {
        reused[a.key!] = wi.evidenceUrls![twin.key!]!;
        continue;
      }
      const content = await this.k.objects.get(a.key!).catch(() => undefined);
      if (content && content.byteLength <= EVIDENCE_MAX_BYTES) files.push({ key: a.key!, path: `${wi.id}/${a.key!.replace(/^runs\//, "").replaceAll("/", "-")}`, content });
    }
    if (Object.keys(reused).length) {
      const now = this.get(wi.id) ?? wi;
      now.evidenceUrls = { ...now.evidenceUrls, ...reused };
      this.save(now);
      wi.evidenceUrls = now.evidenceUrls;
    }
    if (!files.length) return;
    try {
      const urls = await forge.publishFiles(repo, { branch: EVIDENCE_BRANCH, message: `Evidence for ${wi.id}: ${wi.title}`.slice(0, 200), files: files.map(({ path, content }) => ({ path, content })) });
      const now = this.get(wi.id) ?? wi;
      now.evidenceUrls = { ...now.evidenceUrls, ...Object.fromEntries(files.flatMap((f) => (urls.find((u) => u.path === f.path) ? [[f.key, urls.find((u) => u.path === f.path)!.url]] : []))) };
      this.save(now);
      wi.evidenceUrls = now.evidenceUrls;
    } catch (err) {
      this.k.audit("kiln", "evidence.publish_failed", wi.id, { repo: `${repo.owner}/${repo.name}`, error: err instanceof Error ? err.message.slice(0, 300) : String(err) });
    }
  }

  /** The title and description the latest implement run reported for the pull request, if any. */
  private agentPullRequest(wi: Item): { title: string; body: string } | undefined {
    const agents = this.resolved(wi).agents;
    for (const run of this.k.runs.list({ workItemId: wi.id })) {
      if (agents[run.agent]?.agentType !== "IMPLEMENT") continue;
      const pr = reportedPullRequest(run.result);
      if (pr) return pr;
    }
    return undefined;
  }

  /** `Closes #7` when the work started from a GitHub issue, so merging the pull request (in `prRepo`) closes the issue. */
  private closingLine(wi: Item, prRepo: string): string {
    const { provider, repo, number, url } = wi.source;
    const target = this.repoByKey(wi, prRepo) ?? this.repoOf(wi);
    if (provider !== "github" || (target.forge ?? "github") !== "github" || !repo || !number || !/\/issues\/\d+$/.test(url ?? "")) return "";
    return `Closes ${repo.toLowerCase() === `${target.owner}/${target.name}`.toLowerCase() ? "" : repo}#${number}`;
  }

  /**
   * The pull request description: the implement agent's Why / What / Verification when it wrote
   * one, otherwise the request and its criteria; then the evidence and the tracking reference.
   */
  private prBody(wi: Item, repo = wi.pr?.repo ?? `${this.repoOf(wi).owner}/${this.repoOf(wi).name}`): string {
    const tracking = [this.closingLine(wi, repo), `Work item: ${this.k.link(`/runs/${wi.id}`)}`, wi.source.url ? `Source: ${wi.source.url}` : "", wi.trackerKey ? `Tracker: ${wi.trackerKey}` : ""].filter(Boolean);
    const written = this.agentPullRequest(wi)?.body;
    const body = written
      ? [written, ...this.evidenceLines(wi), "", "---", ...tracking].join("\n")
      : [
          ...tracking,
          "",
          wi.body,
          ...(wi.spec?.criteria.length ? ["", "## Acceptance criteria", ...wi.spec.criteria.map((c) => `- [ ] ${c}`)] : []),
          ...this.evidenceLines(wi),
        ].join("\n");
    return (wi.prs ?? []).length > 1 ? withChangeSetSection(body, wi.prs!, repo).trimEnd() : body;
  }

  /** Rewrite every pull request description of the change set (evidence, siblings). */
  private async updatePrBodies(wi: Item) {
    for (const p of wi.prs ?? []) {
      const repo = this.repoByKey(wi, p.repo);
      if (repo) await this.publishEvidence(wi, repo);
      if (repo) await this.forgeOf(repo).updatePullRequest(repo, p.number, { body: this.prBody(wi, p.repo) }).catch(() => undefined);
    }
  }

  /** Whether the work item's branch is on the forge: a pull request exists or one of its runs pushed it. */
  private hasBranch(wi: Item): boolean {
    if (wi.pr || wi.prs?.length) return true;
    return this.k.runs.list({ workItemId: wi.id }).some((r) => ((r.result?.pushed as unknown[] | undefined) ?? []).length > 0);
  }

  /** Repositories the work item's runs pushed its branch to. */
  private pushedRepos(wi: Item): string[] {
    const seen = new Set<string>();
    for (const r of this.k.runs.list({ workItemId: wi.id }).reverse()) {
      for (const p of (r.result?.pushed as { repo: string }[] | undefined) ?? []) seen.add(p.repo);
    }
    return [...seen];
  }

  /** Apply `change` to `wi` and to the stored copy, and save the stored copy, so changes others saved meanwhile stay. */
  private updateStored(wi: Item, change: (x: Item) => void) {
    change(wi);
    const stored = this.get(wi.id) as Item | undefined;
    if (!stored || stored === wi) return this.save(wi);
    change(stored);
    this.save(stored);
  }

  /**
   * One pull request per changed repository the branch was pushed to, each listing its siblings
   * (ADR-020). A repository a run changed outside the set joins it. Returns the first one.
   */
  private async ensurePullRequest(wi: Item, draft: boolean, fail?: (message: string) => void) {
    if (!this.hasBranch(wi)) return undefined;
    if (!this.changeSets(wi)) return this.ensureOnePullRequest(wi, this.repoOf(wi), draft, fail);
    for (const key of this.pushedRepos(wi)) {
      if (this.repoByKey(wi, key) && joinChangeSet(wi, key) && changedRepos(wi).length > 1) this.updateStored(wi, (x) => this.say(x, "foreman", "foreman", `${key} changed too; it joins the change set.`));
    }
    const pushed = new Set(this.pushedRepos(wi).map((k) => k.toLowerCase()));
    const before = (wi.prs ?? []).length;
    let first: Awaited<ReturnType<Workflow["ensureOnePullRequest"]>>;
    for (const key of changedRepos(wi)) {
      const repo = this.repoByKey(wi, key);
      if (!repo || (!prFor(wi, key) && !pushed.has(key.toLowerCase()))) continue;
      const pr = await this.ensureOnePullRequest(wi, repo, draft, fail);
      first ??= pr;
    }
    // A pull request joined: every one lists it (the first ones were opened before it existed).
    if ((wi.prs ?? []).length > before && (wi.prs ?? []).length > 1) await this.updatePrBodies(wi);
    const { repos, prs, pr } = wi;
    this.updateStored(wi, (x) => Object.assign(x, { repos, prs, pr }));
    return first;
  }

  /** Opens or updates one pull request. `fail` takes the error instead of the task's conversation. */
  private async ensureOnePullRequest(wi: Item, repo: ReturnType<Workflow["repoOf"]>, draft: boolean, fail?: (message: string) => void) {
    const key = `${repo.owner}/${repo.name}`;
    const alias = this.resolved(wi).factory.alias ?? wi.factory;
    await this.publishEvidence(wi, repo);
    const body = this.prBody(wi, key);
    const title = this.agentPullRequest(wi)?.title;
    const branch = this.branch(wi);
    const existing = prFor(wi, key);
    if (existing) {
      const pr = await this.forgeOf(repo).updatePullRequest(repo, existing.number, { ...(title ? { title } : {}), body, draft });
      return pr;
    }
    try {
      const base = wi.repos?.find((r) => r.repo.toLowerCase() === key.toLowerCase())?.base;
      const pr = await this.forgeOf(repo).openPullRequest({ repo, head: branch, ...(base ? { base } : {}), title: title ?? wi.title, body, labels: [`factory:${alias}`], draft });
      const d = (wi.prs ?? []).length ? undefined : wi.pendingDiff;
      const openedAt = this.k.clock.now().toISOString();
      // Recorded on the stored item too: a message that arrived during the forge call is kept.
      this.updateStored(wi, (x) => {
        upsertPr(x, { repo: pr.repo, number: pr.number, url: pr.url, openedAt, ...(d ? { additions: d.additions, deletions: d.deletions, changedFiles: d.files, commits: 1 } : {}) });
        if (d) delete x.pendingDiff;
      });
      this.k.bus.publish("pull_request.opened", { workItemId: wi.id, repo: pr.repo, number: pr.number, url: pr.url, branch });
      return pr;
    } catch (err) {
      const message = `Could not open a pull request in ${key}: ${err instanceof Error ? err.message : String(err)}`;
      if (fail) fail(message);
      else this.updateStored(wi, (x) => this.say(x, "kiln", "system", message));
      return undefined;
    }
  }

  private async build(wi: Item, stage: PlanStage): Promise<StepResult> {
    if (wi.state !== "building") wi = this.move(wi, "building", `${stage.id} started`);
    const units = stage.fan_out === "per_user_story" && wi.spec?.stories.length ? wi.spec.stories : [undefined];
    let failed: Run | undefined;
    let last: Run | undefined;
    for (const story of units) {
      const run = await this.agentRun(wi, stage.agent!, stage.id, this.briefing(wi, story ? ["", `Implement this user story now: ${story}`] : ["", "Implement the change and its tests."]));
      if (run.status !== "succeeded") failed = run;
      last = run;
    }
    if (failed) {
      wi.loops[`${stage.id}-errors`] = (wi.loops[`${stage.id}-errors`] ?? 0) + 1;
      this.save(wi);
      if (wi.loops[`${stage.id}-errors`]! >= 2) {
        this.park(wi.id, `${stage.agent} failed twice: ${failed.summary}`);
        await this.k.gates.open({ workItem: wi, kind: "question", name: "build-failed", title: `${stage.agent} could not finish "${wi.title}"`, question: failed.summary });
        return "wait";
      }
      return "continue";
    }
    if (!this.hasBranch(wi)) return this.finishWithoutChanges(wi, last?.summary);
    const hadPr = Boolean(wi.pr);
    const pr = await this.ensurePullRequest(wi, false);
    if (pr && last) this.k.runs.addArtifact(last.id, { kind: "pr", name: `${pr.repo}#${pr.number}${hadPr ? " (updated)" : ""}`, url: pr.url });
    wi.review = undefined;
    return this.nextStage(wi);
  }

  private async verify(wi: Item, stage: PlanStage): Promise<StepResult> {
    if (!this.hasBranch(wi)) return this.finishWithoutChanges(wi, this.lastSummary(wi));
    const repo = this.repoOf(wi);
    const requires = stage.requires ?? ["ci_green"];
    const problems: string[] = [];
    if (stage.agent) {
      const run = await this.agentRun(wi, stage.agent, stage.id, this.briefing(wi, ["", "Verify the change against every acceptance criterion. Record a Playwright video per criterion (title tests AC1, AC2, …)."]), {
        push: false,
        collect: async (sandbox, cwd, run) => {
          wi.evidence = await collectPlaywrightEvidence({ sandbox, store: this.k.objects, workItemId: wi.id, cwd, run: false });
          for (const a of wi.evidence.artifacts.filter((x) => x.kind === "video")) {
            run.artifacts.push({ kind: "video", name: a.key.split("/").pop()!, key: a.key, url: fileUrl(a.key), contentType: "video/webm" });
          }
        },
      });
      const fresh = this.get(wi.id)!;
      fresh.evidence = wi.evidence;
      Object.assign(wi, fresh);
      // What verification recorded goes into the pull request description.
      await this.updatePrBodies(wi);
      if (requires.includes("tests_pass") && run.result?.testsPassed !== true) problems.push("tests did not pass");
    }
    if (requires.includes("criteria_videos") && wi.spec?.criteria.length) {
      const ids = wi.spec.criteria.map((c) => /^(AC\d+)/.exec(c)?.[1] ?? c);
      const covered = wi.evidence ? criteriaCovered(wi.evidence, ids) : { ok: false, missing: ids };
      if (!covered.ok) problems.push(`no passing video for ${covered.missing.join(", ")}`);
    }
    if (requires.includes("ci_green") && wi.branch) {
      const checks = await this.checksOfSet(wi);
      if (checks.status === "pending") {
        wi.blockedReason = "waiting for CI";
        this.save(wi);
        return "wait";
      }
      if (checks.status === "failure") problems.push(`CI failed: ${checks.runs.filter((r) => r.conclusion !== "success").map((r) => r.name).join(", ")}`);
    }
    wi.blockedReason = undefined;
    if (problems.length) return this.loopBack(wi, stage, problems.join("; "));
    this.save(wi);
    return this.nextStage(wi);
  }

  private async previewStage(wi: Item, stage: PlanStage): Promise<StepResult> {
    const accepted = this.k.gates.list({ workItemId: wi.id }).find((g) => g.kind === "preview" && g.state === "approved" && g.name === (stage.gate ?? "preview-acceptance") && g.openedAt >= (wi.previewDeployedAt ?? ""));
    if (accepted) return this.nextStage(wi);
    if (!this.k.preview || !wi.pr) return this.nextStage(wi);
    const env = this.k.variables.forFactory(wi.factory)?.env;
    const deployed = await this.k.preview.deploy({ repo: wi.pr.repo, branch: wi.branch!, pr: wi.pr.number, ...(env ? { env } : {}) });
    wi.previewUrl = deployed.url;
    wi.previewDeployedAt = this.k.clock.now().toISOString();
    const card = previewCard({ ...(wi.evidence ?? { workItemId: wi.id, criteria: {}, artifacts: [] }), previewUrl: deployed.url, prUrl: wi.pr.url }, wi.title);
    const [owner, name] = wi.pr.repo.split("/");
    await this.forgeOf({ owner: owner!, name: name! }).comment({ owner: owner!, name: name! }, wi.pr.number, card);
    this.save(wi);
    if (!stage.gate) return this.nextStage(wi);
    this.move(wi, "awaiting_preview", "preview deployed");
    await this.k.gates.open({
      workItem: wi,
      kind: "preview",
      name: stage.gate,
      def: this.gateDef(wi, stage.gate),
      title: `Accept the preview of "${wi.title}"`,
      question: card,
      evidence: [{ label: "Preview", url: deployed.url }, ...(wi.evidence?.artifacts.filter((a) => a.kind === "video").map((a) => ({ label: a.key.split("/").pop()!, url: a.url })) ?? [])],
    });
    return "wait";
  }

  private async review(wi: Item, stage: PlanStage): Promise<StepResult> {
    wi = this.move(wi, "reviewing", "review started");
    const r = this.resolved(wi);
    const riskState = await this.diffSummary(wi);
    const risk = await runDecision("review-risk", r.parsed.decisions["review-risk"] ?? BUILTIN_DECISIONS["review-risk"]!, riskState, this.k.decide);
    this.k.logDecision(risk, riskState, { workItemId: wi.id });
    const reviewers = [wi.requester];
    const run = await this.agentRun(wi, stage.agent!, stage.id, this.briefing(wi, ["", `Review the pull request ${wi.pr?.url ?? ""} adversarially. Report findings; do not post them yourself.`]), { push: false });
    const res = (run.result ?? {}) as { verdict?: string; findings?: string[] };
    const verdict = res.verdict ?? "accepted";
    // Nobody reads the code when the risk check says so and the reviewer agent agrees (ADR-010); a person still merges.
    wi.review = { verdict, findings: res.findings ?? [], reviewers, needsHuman: !(risk.action === "skip_review" && verdict === "accepted") };
    this.save(wi);
    if (verdict === "changes_requested" && (res.findings?.length ?? 0) > 0) {
      const max = stage.max_loops ?? 3;
      // Advisory reviews loop only while there is a loop to take; they never park the work.
      if (stage.on_fail && (!stage.advisory || (wi.loops[stage.id] ?? 0) < max)) return this.loopBack(wi, stage, `${res.findings!.length} review finding(s)`);
      if (!stage.advisory) return this.loopBack(wi, stage, `${res.findings!.length} review finding(s)`);
      if (wi.pr) {
        const [owner, name] = wi.pr.repo.split("/");
        await this.forgeOf({ owner: owner!, name: name! }).comment({ owner: owner!, name: name! }, wi.pr.number, ["Advisory review findings:", ...res.findings!.map((f) => `- ${f}`)].join("\n"));
      }
    }
    if (verdict === "needs_human" && wi.pr) {
      const [owner, name] = wi.pr.repo.split("/");
      await this.forgeOf({ owner: owner!, name: name! }).comment({ owner: owner!, name: name! }, wi.pr.number, ["Findings that need a person's judgment:", ...(res.findings ?? []).map((f) => `- ${f}`)].join("\n"));
    }
    return this.nextStage(wi);
  }

  /** What review-risk looks at: the pull request's changed files and line counts. */
  private async diffSummary(wi: Item): Promise<{ title: string; files: string[]; additions: number; deletions: number }> {
    const base = { title: wi.title, files: [] as string[], additions: wi.pr?.additions ?? 0, deletions: wi.pr?.deletions ?? 0 };
    if (!wi.pr) return base;
    const [owner, name] = wi.pr.repo.split("/");
    const forge = this.forgeOf({ owner: owner!, name: name! });
    if (!forge.pullRequestFiles) return base;
    const files = await forge.pullRequestFiles({ owner: owner!, name: name! }, wi.pr.number).catch(() => undefined);
    if (!files) return base;
    return { title: wi.title, files: files.map((f) => f.path), additions: files.reduce((n, f) => n + f.additions, 0), deletions: files.reduce((n, f) => n + f.deletions, 0) };
  }

  /** `summary`: what changed and where to look, written by the agent foreman for the reviewer. */
  private async handoff(wi: Item, summary?: string): Promise<StepResult> {
    if (wi.state === "handed_off") return "wait";
    if (!wi.pr) return this.finishWithoutChanges(wi, this.lastSummary(wi));
    // A pull request closed while the work ran: there is nothing to merge until it is reopened.
    if (this.closedPrs(wi).length) {
      this.save(wi);
      this.parkClosed(wi.id);
      return "wait";
    }
    const repo = this.repoOf(wi);
    await this.forgeOf(repo).addLabels(repo, wi.pr.number, [`factory:${this.resolved(wi).factory.alias ?? wi.factory}`]);
    this.move(wi, "handed_off", "pull request ready for a human merge");
    const skip = wi.review?.needsHuman === false;
    const msg = [skip ? `Ready to merge, no code review needed: ${wi.pr.url}` : `Ready for review: ${wi.pr.url}`, wi.previewUrl ? `Preview: ${wi.previewUrl}` : "", wi.review?.verdict === "needs_human" ? "Some review findings need your judgment; they are on the PR." : ""].filter(Boolean).join("\n");
    await this.k.notify(wi, msg);
    // Low risk: no inbox item; the task is listed as ready to merge (ReviewService.readyToMerge).
    if (!skip) await this.k.gates.open({ workItem: wi, kind: "merge", name: "merge", title: `Review "${wi.title}"`, question: `${summary ? `${summary}\n\n` : ""}Review the changes, then merge ${wi.pr.url}.`, evidence: [{ label: "Pull request", url: wi.pr.url }], assignees: wi.review?.reviewers });
    await this.moveTrackerIssue(wi, "handoff");
    return "done";
  }

  /** A session work item (ADR-021). */
  isSession(wi: WorkItem): boolean {
    return (wi as Item).plan?.mode === "session";
  }

  /**
   * One turn of a session: the session's agent works the request (first turn) or the messages since the last turn, in
   * the session's kept sandbox, resuming its Claude session. Then the branch is pushed, a draft pull request is opened or
   * updated, and the agent's answer goes to the person. The task waits in handed_off for the next message.
   */
  private async sessionTurn(wi: Item): Promise<StepResult> {
    const s: SessionState = wi.session ?? { turns: 0, pending: [] };
    const first = s.turns === 0;
    if (!first && !s.pending.length) {
      // Nothing new to work on: the task waits for the person, not in building.
      if (wi.state === "building") this.move(wi, "handed_off", "nothing to continue");
      // A pull request closed meanwhile: nothing is left to merge, so the task parks for it (as after a turn).
      if (this.closedPrs(this.get(wi.id)!).length) this.parkClosed(wi.id);
      return "done";
    }
    const messages = s.pending.map((m) => `${m.by}: ${m.text}`).join("\n\n");
    // Without the kept sandbox (a restart, the idle limit) Claude starts over: it gets the request and everything since.
    const cold = [this.briefing(wi), "", "This continues earlier work on this branch; the conversation so far is above.", "", "New:", messages].join("\n");
    const warm = !first && Boolean(s.harnessSessionId) && this.k.runs.hasSession(wi.id);
    const brief = warm
      ? { prompt: messages, attachments: await this.linearUploads(wi, [messages]) }
      : await this.sessionBrief(wi, first ? undefined : { author: s.pending.map((m) => m.by).join(", "), text: messages }, first ? this.briefing(wi) : cold);
    const prompt = brief.prompt;
    wi.session = { ...s, turns: s.turns + 1, pending: [], prAttempts: 0, prRetryAt: undefined };
    // The review of the last turn's work is out of date once the session works again.
    for (const g of this.k.gates.list({ workItemId: wi.id, state: "open" })) if (g.kind === "merge") this.k.store.put(C.gates, { ...g, state: "expired", decidedBy: "kiln:revision" });
    wi.blockedReason = undefined;
    if (wi.state !== "building") wi = this.move(wi, "building", first ? "session started" : "session continued");
    else this.save(wi);
    if (first) await this.moveTrackerIssue(wi, "handoff");
    const agent = wi.plan!.stages[0]!.agent!;
    this.checkBudget(wi);
    const run = await this.k.runs.execute({
      factory: wi.factory,
      sha: wi.definitionSha,
      agent,
      stage: "session",
      prompt,
      attachments: brief.attachments,
      extraInstructions: SESSION_INSTRUCTIONS,
      workItem: wi,
      branch: this.branch(wi),
      push: true,
      overrides: wi.execution,
      workItemBudgetUsd: this.itemBudget(wi),
      session: { key: wi.id, ...(warm ? { resume: s.harnessSessionId, coldPrompt: cold } : {}) },
      ask: true,
    });
    const fresh = this.get(wi.id)!;
    this.countRun(fresh, run);
    if (run.harnessSessionId) fresh.session = { ...fresh.session!, harnessSessionId: run.harnessSessionId };
    this.say(fresh, agent, "agent", run.summary || `${agent} ${run.status}`);
    this.save(fresh);
    Object.assign(wi, fresh);
    const stopped = run.status === "cancelled" || run.status === "blocked";
    if (!stopped && this.hasBranch(wi)) {
      const errors: string[] = [];
      await this.ensurePullRequest(wi, true, (m) => errors.push(m));
      this.notePullRequest(wi.id, run, errors);
    }
    const answer = stopped
      ? `Stopped. Send a message to continue.`
      : run.status === "succeeded"
        ? [run.summary?.trim() || "Done.", wi.pr ? `\nPull request: ${wi.pr.url}` : ""].join("")
        : `I could not finish this turn: ${run.summary || run.error?.message || run.status}`;
    await this.k.notify(wi, answer);
    const now = this.get(wi.id)!;
    if (now.state !== "building") return "done";
    // A turn that failed and left nothing to review is not ready for review: the task stops and says why.
    // The turn's request goes back in the queue, so a retry works on it again and a message adds to it.
    if (!stopped && run.status !== "succeeded" && !now.pr && !now.session?.pending.length) {
      now.session = { ...now.session!, turns: s.turns, pending: s.pending };
      this.save(now);
      this.park(now.id, `${agent} could not finish: ${run.summary || run.error?.message || run.status}. Send a message or retry to try again.`);
      return "done";
    }
    this.askForVideo(now as Item, run);
    this.move(now, "handed_off", stopped ? "turn stopped" : "turn finished");
    // Its pull request was closed during the turn: the session needs a person, not a merge.
    if (this.closedPrs(now).length) this.parkClosed(now.id);
    const after = this.get(wi.id) as Item;
    if (after.session?.pending.length) return "continue";
    // The work is ready for a person: the pull request goes to the requester's inbox, with Kiln's review page.
    if (run.status === "succeeded" && after.state === "handed_off" && after.pr)
      await this.k.gates.open({
        workItem: after,
        kind: "merge",
        name: "merge",
        title: `Review "${after.title}"`,
        question: `${run.summary?.trim() ? `${run.summary.trim()}\n\n` : ""}Review the changes, then merge ${after.pr.url}.`,
        evidence: [
          { label: "Pull request", url: after.pr.url },
          { label: "Review in Kiln", url: this.k.link(`/review/${after.id}`) },
        ],
      });
    return "done";
  }

  /**
   * A turn that changed what people see (pages, styles, components) and saved no video gets one follow-up from Kiln in
   * the same session: record the video. Once per task; the next turn's video is linked from the pull request.
   */
  private askForVideo(wi: Item, run: Run) {
    if (run.status !== "succeeded" || !wi.session || wi.session.videoAsked) return;
    // A turn that ended on its question, or whose pull request closed, needs the person first.
    if (this.k.gates.list({ workItemId: wi.id, state: "open" }).some((g) => g.kind === "question") || this.closedPrs(wi).length) return;
    const visible = (ChangedFiles.safeParse(run.result?.changedFiles).data ?? []).filter(isVisibleFile);
    if (!visible.length || this.k.runs.get(run.id)?.artifacts.some((a) => a.kind === "video")) return;
    const text = [
      `Your change touches what people see (${visible.slice(0, 5).join(", ")}) but no video of it working was saved.`,
      "Record a short video of it now, as described in <visual_proof>: open the page or start the app, do what a user does, and end on the result. Save it in .kiln/artifacts/ and do not commit it.",
      "Also save two screenshots of the same view in .kiln/artifacts/: before-<what>.png of the page as it was before your change (check the base branch out into a temporary folder with `git worktree add` and open the page from there) and after-<what>.png with your change.",
      "Change code only if the video shows it does not work. End your turn with one line saying what the video shows.",
    ].join(" ");
    wi.session = { ...wi.session, videoAsked: true, pending: [...wi.session.pending, { by: "kiln", text }] };
    this.save(wi);
    this.k.audit("kiln", "session.video_requested", wi.id, { runId: run.id, files: visible.slice(0, 20) });
  }

  /**
   * After a try to open the session's pull request: show it on the run that pushed, or schedule the next try. The
   * task says so once, on the first failure, and again when Kiln stops trying.
   */
  private notePullRequest(id: string, run: Run | undefined, errors: string[]) {
    const wi = this.get(id) as Item | undefined;
    if (!wi?.session) return;
    // Every pull request of the change set shows on the run.
    const shown = new Set((run && this.k.runs.get(run.id)?.artifacts.filter((a) => a.kind === "pr").map((a) => a.url)) ?? []);
    for (const p of run ? (wi.prs ?? []) : []) if (!shown.has(p.url)) this.k.runs.addArtifact(run!.id, { kind: "pr", name: `${p.repo}#${p.number}`, url: p.url });
    if (!errors.length) {
      if (wi.session.prAttempts) {
        wi.session = { ...wi.session, prAttempts: 0, prRetryAt: undefined };
        this.save(wi);
      }
      return;
    }
    // A repository whose pull request failed is tried again, also when another repository's opened.
    const n = wi.session.prAttempts ?? 0;
    const wait = (this.k.options.sessionPrRetryDelaysMs ?? SESSION_PR_RETRY_MS)[n];
    wi.session = { ...wi.session, prAttempts: n + 1, prRetryAt: wait === undefined ? undefined : new Date(this.k.clock.now().getTime() + wait).toISOString() };
    const error = errors.map((e) => e.replace(/\.$/, "")).join("; ");
    if (n === 0) this.say(wi, "kiln", "system", `${error}. Kiln tries again in a few minutes.`);
    else if (wait === undefined) this.say(wi, "kiln", "system", `${error}. Kiln stopped trying; the next push or message tries again.`);
    this.save(wi);
  }

  /**
   * A session whose branch is on the forge without a pull request gets its draft one: a follow-up on the run page or a
   * subagent pushed after the turn ended, or opening it failed. `pushedBy` is a run of the task that just finished
   * after pushing: it starts the tries over. On the tick (no run), a failed try is repeated after 1, 5 and 15
   * minutes, then Kiln stops. Runs under the task's lock, so it never overlaps a turn; a turn opens its own.
   */
  ensureSessionPullRequest(id: string, pushedBy?: Run): Promise<void> {
    if (this.openingPr.has(id)) return Promise.resolve();
    this.openingPr.add(id);
    const prev = this.locks.get(id) ?? Promise.resolve();
    const next = prev.then(() => this.openSessionPullRequest(id, pushedBy));
    const held = next.catch(() => undefined);
    this.locks.set(id, held);
    return next.finally(() => {
      this.openingPr.delete(id);
      if (this.locks.get(id) === held) this.locks.delete(id);
    });
  }

  /**
   * Whether the tick should try to open this session's pull request: it waits for a reply (no turn is running), its
   * branch was pushed without a pull request, and no try failed or the next try is due. Cheap; no forge call.
   */
  sessionPullRequestDue(wi: WorkItem): boolean {
    const item = wi as Item;
    if (!this.isSession(item) || (item.pr && !item.session?.prAttempts) || !["handed_off", "blocked"].includes(item.state) || this.openingPr.has(item.id) || this.locks.has(item.id)) return false;
    const s = item.session;
    if (s?.prAttempts && (!s.prRetryAt || s.prRetryAt > this.k.clock.now().toISOString())) return false;
    return this.hasBranch(item);
  }

  private async openSessionPullRequest(id: string, pushedBy?: Run) {
    let wi = this.get(id) as Item | undefined;
    if (!wi || !this.isSession(wi) || !["handed_off", "blocked"].includes(wi.state) || !this.hasBranch(wi)) return;
    if (wi.pr && !wi.session?.prAttempts) return;
    if (pushedBy && wi.session?.prAttempts) {
      wi.session = { ...wi.session, prAttempts: 0, prRetryAt: undefined };
      this.save(wi);
    }
    const s = wi.session;
    if (!pushedBy && s?.prAttempts && (!s.prRetryAt || s.prRetryAt > this.k.clock.now().toISOString())) return;
    const run =
      pushedBy ??
      this.k.runs
        .list({ workItemId: id })
        .filter((r) => ((r.result?.pushed as unknown[] | undefined) ?? []).length > 0)
        .sort((a, b) => (b.finishedAt ?? b.startedAt ?? "").localeCompare(a.finishedAt ?? a.startedAt ?? ""))[0];
    const before = (wi.prs ?? []).length;
    const errors: string[] = [];
    const pr = await this.ensurePullRequest(wi, true, (m) => errors.push(m));
    this.notePullRequest(id, run, errors);
    wi = this.get(id) as Item;
    if (pr && (wi.prs ?? []).length > before) await this.k.notify(wi, `Pull request: ${pr.url}`);
  }

  /** A person's message in a session: fed into the running turn, or the next turn's request. */
  /** `review`: a review made in Kiln's review page, acted on even from someone the factory does not take follow-ups from. */
  async sessionMessage(
    id: string,
    by: string,
    text: string,
    via = "web",
    attachments: Attachment[] = [],
    opts: { review?: boolean; recorded?: boolean; notTo?: string; answer?: boolean } = {},
  ) {
    const wi = this.get(id) as Item | undefined;
    if (!wi || !this.isSession(wi) || !isActive(wi.state)) return;
    // `recorded`: the message is already in the conversation (a forge review declined before it was made in Kiln).
    if (!opts.recorded) this.addMessage(id, by, text, attachments);
    // The agent reads the files from the conversation; the turn names them.
    if (attachments.length) text = `${text}\n(attached ${attachments.map((a) => a.name).join(", ")})`;
    // `answer`: deciding the question gate already checked who may answer.
    if (!opts.review && !opts.answer && !this.k.runs.mayFollowUpTask(wi, by)) {
      this.k.audit(by, "work_item.followup_declined", id, { via });
      return;
    }
    this.unparkSession(id, by);
    await this.feedSession(id, by, text, opts.notTo);
  }

  /**
   * Kiln's own news for a session's agent (its CI failed, its pull request conflicts): `prompt` is fed in like a
   * person's message, without the follow-up permission a person needs, and `summary` shows on the task. False when the
   * task is not a live session.
   */
  async sessionNotice(id: string, prompt: string, summary: string): Promise<boolean> {
    const wi = this.get(id) as Item | undefined;
    if (!wi || !this.isSession(wi) || !isActive(wi.state)) return false;
    this.say(wi, "kiln", "system", summary);
    this.save(wi);
    await this.feedSession(id, "kiln", prompt);
    return true;
  }

  /** `notTo`: a run that is ending (it stopped waiting for an answer) would drop the message. */
  private async feedSession(id: string, by: string, text: string, notTo?: string) {
    const live = this.k.runs.list({ workItemId: id }).find((r) => r.id !== notTo && this.k.runs.isActive(r.id) && r.status === "running");
    if (live) {
      try {
        await this.k.runs.steer(live.id, text, by);
        return;
      } catch {
        // The turn ended meanwhile: the message waits for the next turn.
      }
    }
    const fresh = this.get(id) as Item;
    fresh.session = { ...(fresh.session ?? { turns: 1, pending: [] }), pending: [...(fresh.session?.pending ?? []), { by, text }] };
    this.save(fresh);
    // A session that stopped on a failed turn starts again from the message.
    if (fresh.state === "blocked") void this.resume(id, `resumed after a message from ${by}`);
    else void this.advance(id);
  }

  /** A parked session (a restart, a failed turn) goes back to work on a message: its next turn runs. */
  private unparkSession(id: string, by: string) {
    const wi = this.get(id);
    // A gate still open (a question, a budget stop) or a closed pull request keeps it parked: that needs its own answer.
    if (wi?.state !== "blocked" || this.k.gates.list({ workItemId: id, state: "open" }).length || this.closedPrs(wi).length) return;
    wi.blockedReason = undefined;
    this.move(wi, "handed_off", `continued by ${by}`);
  }

  /**
   * A session's prompt from its Linear issue: the issue, its comment threads and the repository, with the files
   * uploaded to the issue downloaded for the agent. Without the Linear app (or for another source), `fallback`.
   */
  private async sessionBrief(wi: Item, newComment: { author: string; text: string } | undefined, fallback: string): Promise<{ prompt: string; attachments: Attachment[] }> {
    const api = this.k.integrations.linearAgent;
    const issueId = wi.source.provider === "linear" ? wi.source.issueId : undefined;
    const issue = api && issueId ? await api.issueContext(issueId).catch(() => undefined) : undefined;
    if (!issue) return { prompt: fallback, attachments: [] };
    // The first turn picks the repositories in Cyrus's order; later turns keep them.
    let unclear = false;
    if (!wi.repos?.length) {
      const all = this.resolved(wi).factory.repositories;
      const routing = routeSession(issue, all.map((r) => ({ key: `${r.owner}/${r.name}`, name: r.name, routing: r.routing })));
      unclear = routing.method === "unclear";
      if (unclear) setRepos(wi, all.filter((r) => !r.deferred).map((r) => ({ repo: `${r.owner}/${r.name}`, role: "context" as const })));
      else setRepos(wi, routing.repos.map((r) => ({ repo: r.key, ...(r.base ? { base: r.base } : {}), role: "changed" as const })));
      this.save(wi);
      this.k.audit("kiln", "work_item.routed", wi.id, { method: routing.method, repos: wi.repos?.map((r) => r.repo) });
    }
    const repos = (wi.repos ?? []).map((r) => ({ name: r.repo, baseBranch: r.base ?? "the repository's default branch" }));
    const texts = [issue.description, ...issue.comments.map((c) => c.body), newComment?.text ?? ""];
    return { prompt: sessionPrompt({ issue, repositories: repos, newComment, askRepository: unclear }), attachments: await this.linearUploads(wi, texts) };
  }

  /** Files on Linear's upload host that `texts` link to, stored as the turn's attachments (at most 20). */
  private async linearUploads(wi: Item, texts: string[]): Promise<Attachment[]> {
    const api = this.k.integrations.linearAgent;
    if (!api || wi.source.provider !== "linear") return [];
    const out: Attachment[] = [];
    for (const url of uploadUrls(texts.join("\n")).slice(0, 20)) {
      const file = await api.download(url).catch(() => undefined);
      if (!file) continue;
      const name = decodeURIComponent(url.split("?")[0]!.split("/").at(-1) || "file");
      const upload = await this.k.files.upload({ name, contentType: file.contentType, bytes: file.bytes, uploader: "linear", factory: wi.factory }).catch(() => undefined);
      if (upload) out.push(upload);
    }
    return out;
  }

  /** "stop" in a session: the running turn stops, and the task waits for the next message. */
  async stopSession(id: string, by: string) {
    const live = this.k.runs.list({ workItemId: id }).filter((r) => this.k.runs.isLive(r.id));
    for (const r of live) await this.k.runs.interrupt(r.id, by).catch(() => undefined);
    if (!live.length) {
      const wi = this.get(id);
      if (wi) await this.k.notify(wi, "Nothing is running. Send a message to continue.");
    }
  }

  /** The issue closed or left the factory in Linear: stop the session and destroy its sandbox. */
  async closeSession(id: string, how: "done" | "canceled" | "unassigned") {
    const wi = this.get(id);
    if (!wi || !isActive(wi.state)) return;
    const by = how === "done" ? "linear:done" : `linear:${how}`;
    if (how === "done" && wi.state === "handed_off") await this.complete(id, { by: "human", ref: `linear:${wi.trackerKey ?? wi.source.issueId ?? id}` });
    else await this.cancel(id, by);
    const closed = this.get(id);
    if (closed && how !== "done") await this.k.notify(closed, how === "unassigned" ? "I've been unassigned and stopped working on this issue." : "The issue was canceled, so I stopped working on it.");
  }

  /** A gate was decided: continue, revise or stop. */
  async onGateDecided(gate: Gate) {
    const wi = this.get(gate.workItemId);
    if (!wi || !isActive(wi.state)) return;
    // A session's question is answered to the run that asked it while that run waits for it. Once it no longer
    // waits (stopped, ended, its wait ran out, or Kiln restarted), the answer or decline goes to the session as a
    // message and starts its next turn. GateService.decide resolves the run's waiter before it calls this, and
    // `awaitsAnswer` is read before any await here: keep it that way, or an answer reaches the run and a new turn both.
    if (this.isSession(wi) && gate.kind === "question") {
      if (gate.runId && (gate.state === "answered" || gate.state === "rejected") && !this.k.runs.awaitsAnswer(gate.id)) {
        const text =
          gate.state === "answered"
            ? `Answer to your question "${gate.title}": ${gate.answer ?? ""}`
            : `Declined your question "${gate.title}"${gate.answer ? `: ${gate.answer}` : ". Decide yourself and say what you assumed."}`;
        // `answer`: GateService.decide already checked that this person may answer, so followUpPermission does not apply.
        await this.sessionMessage(wi.id, gate.decidedBy ?? "a person", text, gate.decidedVia ?? "web", [], { notTo: gate.runId, answer: true });
      }
      return;
    }
    // The person picked the change set's repositories (ADR-020).
    if (gate.name === "repositories" && gate.answer) {
      const keys = this.resolved(wi).factory.repositories.map((x) => `${x.owner}/${x.name}`);
      const picked = keys.filter((k) => gate.answer!.toLowerCase().includes(k.toLowerCase()));
      if (picked.length) {
        setRepos(wi, [...picked.map((repo) => ({ repo, role: "changed" as const })), ...(wi.repos ?? []).filter((r) => r.role === "changed" && prFor(wi, r.repo)), ...keys.map((repo) => ({ repo, role: "context" as const }))]);
        this.say(wi, "foreman", "foreman", `Working in ${changedRepos(wi).join(", ")}.`);
        this.save(wi);
      }
      return;
    }
    if (this.isAgentMode(wi) && !(gate.kind === "merge" && gate.state === "approved")) {
      const by = gate.decidedBy ?? "a person";
      if (wi.state === "blocked") this.unblock(wi.id, `${gate.title} decided`);
      else if (wi.state === "awaiting_spec" || wi.state === "handed_off" || wi.state === "awaiting_preview") this.move(wi, gate.state === "approved" && gate.kind === "spec" ? "building" : gate.kind === "spec" ? "planning" : "building", `${gate.title} ${gate.state}`);
      this.queue(wi.id, "gate_decided", `${gate.kind} "${gate.title}" ${gate.state} by ${by}${gate.answer ? `: ${gate.answer}` : ""}`);
      return;
    }
    if (gate.kind === "merge") {
      if (gate.state === "approved") await this.complete(wi.id, { by: "human", ref: `gate:${gate.id}:${gate.decidedBy}` });
      if (gate.state === "rejected") {
        const by = gate.decidedBy ?? "human";
        const text = gate.answer?.trim() || "Changes requested";
        this.addMessage(wi.id, by, text);
        if (!(await this.revise(wi.id, by, text))) this.park(wi.id, `${by} requested changes: ${text}`);
      }
      return;
    }
    if (gate.kind === "question" && wi.state === "blocked") {
      if (gate.state === "rejected") {
        await this.cancel(wi.id, gate.decidedBy ?? "human");
        return;
      }
      if (gate.answer) this.addMessage(wi.id, gate.decidedBy ?? "human", gate.answer);
      await this.resume(wi.id, "resumed after a human answer");
      return;
    }
    if (gate.state === "rejected" && (gate.kind === "spec" || gate.kind === "preview")) {
      const fresh = this.get(wi.id)!;
      if (gate.answer) fresh.conversation.push({ at: this.k.clock.now().toISOString(), from: gate.decidedBy ?? "human", role: "human", text: gate.answer });
      const target = gate.kind === "spec" ? "spec" : "build";
      const idx = fresh.plan?.stages.findIndex((s) => s.kind === target) ?? -1;
      if (idx >= 0) fresh.plan!.cursor = idx;
      this.save(fresh);
      this.move(fresh, gate.kind === "spec" ? "planning" : "building", `${gate.title} rejected`);
    }
    await this.advance(wi.id);
  }

  /** Completion needs a merge event or a person's confirmation; nothing else completes work. */
  async complete(id: string, completion: { by: "merge" | "human"; ref: string }) {
    const wi = this.get(id);
    if (!wi || wi.state === "complete") return wi;
    wi.completion = completion;
    if (completion.by === "merge" && wi.pr && !wi.pr.mergedAt) upsertPr(wi, { ...wi.pr, mergedAt: this.k.clock.now().toISOString() });
    let next = wi;
    if (wi.state !== "handed_off") next = this.move({ ...wi }, "handed_off", "completed before hand-off");
    next = this.move({ ...next, completion }, "complete", completion.by === "merge" ? `merged (${completion.ref})` : `confirmed by ${completion.ref}`);
    for (const g of this.k.gates.list({ workItemId: id, state: "open" })) {
      this.k.store.put(C.gates, { ...g, state: "approved", decidedBy: completion.by === "merge" ? "forge:merge" : g.decidedBy, decidedAt: this.k.clock.now().toISOString() });
    }
    void this.k.stacks.destroyFor(id).catch(() => undefined);
    void this.k.runs.releaseSession(id);
    await this.moveTrackerIssue(next, "done");
    await this.k.notify(next, `Done: ${next.pr?.url ?? next.title} is ${completion.by === "merge" ? "merged" : "confirmed complete"}.`);
    return next;
  }

  /** Move the tracker issue at hand-off and when done: to the factory's named Linear state, else the first started or completed one. */
  private async moveTrackerIssue(wi: Item, step: "handoff" | "done") {
    if (!wi.trackerKey) return;
    const named = this.resolved(wi).factory.integrations.find((i) => i.type === "linear")?.linear?.states?.[step];
    const linear = this.k.integrations.linearAgent;
    if (named && wi.source.provider === "linear" && linear) {
      await linear.updateState(wi.trackerKey, { name: named }).catch((err) => this.k.notify(wi, `Could not move the Linear issue to "${named}": ${err instanceof Error ? err.message : String(err)}`));
      return;
    }
    if (this.k.tracker) await this.k.tracker.setState(wi.trackerKey, step === "handoff" ? "in_progress" : "done").catch(() => {});
  }

  /** The work item whose change set holds this pull request. */
  private byPullRequest(repo: string, number: number) {
    const same = (p: { repo: string; number: number }) => p.repo.toLowerCase() === repo.toLowerCase() && p.number === number;
    return this.list().find((w) => (w.prs ?? (w.pr ? [w.pr] : [])).some(same));
  }

  /** A merged pull request: the work item is done once every pull request of its change set is merged. */
  async onPullRequestMerged(repo: string, number: number, by?: string) {
    const wi = this.byPullRequest(repo, number);
    if (!wi) return undefined;
    const ref = `${repo}#${number}${by ? ` by ${by}` : ""}`;
    upsertPr(wi, { ...prFor(wi, repo)!, mergedAt: this.k.clock.now().toISOString() });
    const open = (wi.prs ?? []).filter((p) => !p.mergedAt);
    if (open.length) {
      this.say(wi, "kiln", "system", `Merged ${ref}; waiting for ${open.map((p) => `${p.repo}#${p.number}`).join(", ")}.`);
      this.save(wi);
      await this.updatePrBodies(wi);
      return wi;
    }
    this.save(wi);
    return this.complete(wi.id, { by: "merge", ref: (wi.prs ?? []).length > 1 ? (wi.prs ?? []).map((p) => `${p.repo}#${p.number}`).join(", ") : ref });
  }

  /**
   * A pull request was closed without merging: nothing is left to merge, so the work item needs a person instead of
   * waiting for a merge. A change set cannot ship as a whole without it either.
   */
  async onPullRequestClosed(repo: string, number: number) {
    const wi = this.byPullRequest(repo, number);
    if (!wi || !isActive(wi.state)) return wi;
    const prev = prFor(wi, repo);
    if (!prev || prev.mergedAt || prev.closedAt) return wi;
    upsertPr(wi, { ...prev, closedAt: this.k.clock.now().toISOString() });
    this.say(wi, "kiln", "system", `${repo}#${number} was closed without merging. Reopen it, or tell me how to continue.`);
    this.save(wi);
    const at = this.k.clock.now().toISOString();
    for (const g of this.k.gates.list({ workItemId: wi.id, state: "open" })) {
      if (g.kind !== "merge") continue;
      this.k.store.put(C.gates, { ...g, state: "expired", decision: "closed", decidedBy: `forge:closed:${repo}#${number}`, decidedAt: at });
      this.k.bus.publish("gate.decided", { gateId: g.id, workItemId: wi.id, decision: "closed", by: `forge:closed:${repo}#${number}` });
      this.k.audit("forge", "gate.expired", g.id, { reason: `${repo}#${number} closed without merging` });
    }
    // Work in flight (a turn, a revision) finishes first: hand-off parks it then (see handoff and sessionTurn).
    if (wi.state === "handed_off" || wi.state === "blocked") this.parkClosed(wi.id);
    await this.k.notify(wi, `${repo}#${number} was closed; "${wi.title}" needs a person.`);
    return this.get(wi.id);
  }

  /** A pull request closed without merging is reopened: it is open again, and a task parked for it waits for its merge again. */
  async onPullRequestReopened(repo: string, number: number) {
    const wi = this.byPullRequest(repo, number) as Item | undefined;
    const prev = wi && prFor(wi, repo);
    // Nothing to undo: the event is not this task's (automations may still act on it).
    if (!wi || !isActive(wi.state) || !prev?.closedAt) return undefined;
    const closedAt = prev.closedAt;
    upsertPr(wi, { ...prev, closedAt: undefined });
    this.say(wi, "kiln", "system", `${repo}#${number} was reopened.`);
    this.save(wi);
    if (!isClosedPark(wi)) return this.get(wi.id);
    if (this.closedPrs(wi).length) {
      this.parkClosed(wi.id);
      return this.get(wi.id);
    }
    const fresh = this.get(wi.id) as Item;
    fresh.blockedReason = undefined;
    fresh.blockedForClose = undefined;
    this.move(fresh, "handed_off", `${repo}#${number} reopened`);
    // The merge gates this close expired open again, as they were (a session has none).
    const expired = this.k.gates.list({ workItemId: wi.id }).filter((g) => g.kind === "merge" && g.decidedBy === `forge:closed:${repo}#${number}` && (g.decidedAt ?? "") >= closedAt);
    for (const g of expired) await this.k.gates.open({ workItem: fresh, kind: g.kind, name: g.name, def: this.gateDef(fresh, g.name), title: g.title, question: g.question, evidence: g.evidence, assignees: g.assignees });
    return this.get(wi.id);
  }

  /** Pull requests of the task closed without merging. */
  private closedPrs(wi: WorkItem) {
    return (wi.prs ?? (wi.pr ? [wi.pr] : [])).filter((p) => p.closedAt && !p.mergedAt);
  }

  /** Park a task whose pull request was closed without merging: nothing is left to merge, so it needs a person. */
  private parkClosed(id: string) {
    const wi = this.get(id);
    const closed = wi ? this.closedPrs(wi) : [];
    if (!wi || !closed.length) return;
    const names = closed.map((p) => `${p.repo}#${p.number}`).join(", ");
    const reason =
      (wi.prs ?? []).length > 1
        ? `${names} was closed without merging; the change set cannot ship as a whole. Reopen it to continue, or cancel the task.`
        : `${names} was closed without merging. Reopen it to continue, or cancel the task.`;
    // Blocked for another reason (a question, a failure): that reason stays; this one shows once it is resolved.
    if (wi.state === "blocked") {
      if (isClosedPark(wi)) this.update(id, (w) => {
        w.blockedReason = reason;
        w.blockedForClose = reason;
      });
      return;
    }
    this.park(id, reason);
    this.update(id, (w) => {
      if (w.state === "blocked" && w.blockedReason === reason) w.blockedForClose = reason;
    });
  }

  /** What a spec retry can run on: the spec agent, its harness and configured model, the factory's routers and the model that wrote the spec. */
  retryOptions(gateId: string) {
    const { gate, wi } = this.specGate(gateId);
    const r = this.resolved(wi);
    const name = wi.plan?.stages.find((s) => s.kind === "spec")?.agent;
    const agent = name ? r.agents[name] : undefined;
    if (!agent) throw new KilnError("conflict", `work item ${wi.id} has no spec stage`);
    return {
      gateId: gate.id,
      agent: agent.name,
      harness: wi.execution?.harness ?? agent.harness.type,
      model: wi.execution?.model ?? agent.harness.model,
      routers: Object.keys(r.parsed.routers),
      writtenWith: wi.spec?.model,
    };
  }

  /** Throw the spec away and write it again from scratch, ignoring earlier notes; `model` applies to that one spec run. */
  async retrySpec(gateId: string, input: { by: string; via: string; model?: string }): Promise<Gate> {
    const { gate, wi } = this.specGate(gateId);
    if (gate.state !== "open") throw new KilnError("conflict", `gate ${gateId} is ${gate.state}`);
    const router = input.model?.startsWith("router:") ? input.model.slice(7) : undefined;
    if (router !== undefined && !this.resolved(wi).parsed.routers[router]) throw new KilnError("invalid_request", `unknown model router ${router}`);
    const idx = wi.plan?.stages.findIndex((s) => s.kind === "spec") ?? -1;
    if (idx < 0) throw new KilnError("conflict", `work item ${wi.id} has no spec stage`);
    const decided: Gate = {
      ...gate,
      state: "expired",
      decision: "retry",
      decidedBy: input.by,
      decidedVia: input.via,
      decidedAt: this.k.clock.now().toISOString(),
    };
    this.k.store.put(C.gates, decided);
    wi.plan!.cursor = idx;
    delete wi.spec;
    wi.loops.spec = 0;
    wi.loops["spec-errors"] = 0;
    wi.specRetry = {
      ignoreGates: this.k.gates
        .list({ workItemId: wi.id })
        .filter((g) => g.kind === "spec")
        .map((g) => g.id),
      messagesFrom: wi.conversation.length,
      ...(input.model ? { model: input.model } : {}),
    };
    this.save(wi);
    this.touch(wi.id, input.by, `spec retried by ${input.by}${input.model ? ` (${input.model})` : ""}`);
    this.k.bus.publish("gate.decided", { gateId, workItemId: wi.id, decision: "retry", by: input.by });
    this.k.audit(input.by, "gate.retry", gateId, { via: input.via, model: input.model });
    this.move(this.get(wi.id)!, "planning", "spec retried");
    void this.advance(wi.id);
    return decided;
  }

  private specGate(gateId: string): { gate: Gate; wi: Item } {
    const gate = this.k.gates.get(gateId);
    if (!gate) throw new KilnError("resource_not_found", `unknown gate ${gateId}`);
    if (!isSpecGate(gate)) throw new KilnError("conflict", `gate ${gateId} is not a spec review or a failed spec`);
    const wi = this.get(gate.workItemId);
    if (!wi) throw new KilnError("resource_not_found", `unknown work item ${gate.workItemId}`);
    return { gate, wi };
  }

  /** New review comments on a handed-off PR send the work back to implementation. */
  /**
   * A review on a task's pull request. `via` says where it was made: "kiln" (Kiln's review page, by a signed-in person) or
   * the forge. `reviewId` is the forge's id of the review, so the review made in Kiln and the forge's webhook for it are
   * handled once, in either order; without it, the reviewer's forge `login` and the text.
   */
  async onReviewSubmitted(repo: string, number: number, text: string, by: string, opts: { via: string; body?: string; login?: string; reviewId?: string }) {
    const wi = this.byPullRequest(repo, number);
    if (!wi || !isActive(wi.state)) return;
    const key = opts.reviewId ? `review:${opts.reviewId}` : `${opts.login ?? by}:${(opts.body || text).trim()}`;
    const handled = wi.handledReviews ?? [];
    const kiln = opts.via === "kiln";
    const session = this.isSession(wi);
    let deliver = text;
    let recorded = false;
    if (handled.includes(key)) {
      // The forge's webhook came first and carried the review body only: the line comments made in Kiln still go to the agent.
      if (!kiln || handled.includes(`${key}:lines`)) return;
      deliver = text.slice((opts.body ?? "").trim().length).trim();
      if (!deliver) return;
    } else if (handled.includes(`${key}:seen`)) {
      // Declined from the forge and already in the conversation: only the same review made in Kiln acts on it.
      if (!kiln) return;
      recorded = true;
    }
    // A session takes a forge review like any message, under the factory's follow-up permission; one made in Kiln is acted on.
    const acted = !session || kiln || this.k.runs.mayFollowUpTask(wi, by);
    this.update(wi.id, (w) => {
      // A declined review is marked seen, not handled: the same review made in Kiln afterwards is still acted on.
      const marks = !acted ? [`${key}:seen`] : kiln ? [key, `${key}:lines`] : [key];
      w.handledReviews = [...(w.handledReviews ?? []), ...marks.filter((m) => !w.handledReviews?.includes(m))].slice(-50);
      if (acted && w.pr && !w.pr.firstReviewAt) w.pr.firstReviewAt = this.k.clock.now().toISOString();
    });
    if (session) {
      const prefix = deliver === text ? "Pull request review" : "Pull request review, line comments";
      await this.sessionMessage(wi.id, by, `${prefix}: ${deliver}`, opts.via, [], { review: kiln, recorded });
      return;
    }
    this.addMessage(wi.id, by, deliver);
    // Back at work for a review already (the forge's webhook for this one came first, or another review): the build that
    // runs now hears it, so one build answers both. Without a build at work, or if it can't be told, it goes back to build.
    const now = this.get(wi.id)!;
    if (now.state === "building" && now.review?.verdict === "changes_requested") {
      const findings = [...now.review.findings, deliver];
      const buildStage = now.plan?.stages.find((st) => st.kind === "build")?.id;
      const live = this.k.runs.list({ workItemId: wi.id }).find((r) => r.stage === buildStage && this.k.runs.isActive(r.id) && r.status === "running");
      if (live) {
        try {
          await this.k.runs.steer(live.id, `Review findings to address:\n${deliver}`, by);
          this.update(wi.id, (w) => {
            w.review = { ...w.review!, findings, reviewers: [...new Set([...w.review!.reviewers, by])] };
          });
          return;
        } catch (err) {
          this.k.audit(by, "work_item.steer_failed", wi.id, { run: live.id, error: err instanceof Error ? err.message : String(err) });
        }
      }
      // The stage at work keeps its course; once it ends, the build runs again with every finding so far. The findings are
      // kept apart from the item, which the stage at work saves from its own copy.
      const prev = this.k.store.get<PendingRevision>(C.pendingRevisions, wi.id);
      this.k.store.put<PendingRevision>(C.pendingRevisions, {
        id: wi.id,
        findings: prev ? [...prev.findings, deliver] : findings,
        reviewers: [...new Set([...(prev?.reviewers ?? now.review!.reviewers), by])],
      });
      void this.advance(wi.id);
      return;
    }
    await this.revise(wi.id, by, deliver);
  }

  /** Send handed-off work back to the build stage with a person's feedback; false when there is no build stage. */
  private async revise(id: string, by: string, text: string): Promise<boolean> {
    const wi = this.get(id)!;
    const idx = wi.plan?.stages.findIndex((s) => s.kind === "build") ?? -1;
    if (idx < 0) return false;
    for (const g of this.k.gates.list({ workItemId: id, state: "open" })) if (g.kind === "merge") this.k.store.put(C.gates, { ...g, state: "expired", decidedBy: "kiln:revision" });
    wi.plan!.cursor = idx;
    wi.review = { verdict: "changes_requested", findings: [text], reviewers: [by] };
    this.save(wi);
    this.move(wi, "building", `review from ${by}`);
    await this.advance(id);
    return true;
  }
}

/** Review findings waiting for the stage at work to end (keyed by work item id). */
type PendingRevision = { id: string; findings: string[]; reviewers: string[] };

/** Blocked because Kiln parked the task for a pull request closed without merging, and for nothing since. */
function isClosedPark(wi: WorkItem): boolean {
  return wi.state === "blocked" && Boolean(wi.blockedForClose) && wi.blockedReason === wi.blockedForClose;
}

/** Gates a spec retry applies to: a spec review, or the question a failed spec run left. */
export function isSpecGate(g: Pick<Gate, "kind" | "name">): boolean {
  return g.kind === "spec" || g.name === "spec-failed";
}

/** The question name for one repository in the `repositories` decision. */
function repoQuestion(key: string) {
  return `changes_${key.replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}`;
}

/** Which of the factory's repositories a change needs: one yes/no probability per repository (ADR-020). */
function repositoriesDecision(keys: string[]): Decision {
  return {
    description: "Whether the change this work item asks for needs a change in each repository",
    provider: "llm",
    state: ["title", "body", "repositories"],
    questions: Object.fromEntries(keys.map((k) => [repoQuestion(k), { type: "probability" as const }])),
    policy: {},
    on_error: "llm",
    timeout_ms: 15_000,
  };
}

/** Which of the factory's repositories a work item belongs to; the options are the repositories themselves. */
function repositoryDecision(keys: string[]): Decision {
  return {
    description: "The repository a work item belongs to",
    provider: "llm",
    state: ["title", "body", "repositories"],
    questions: { repository: { type: "choice", options: keys } },
    policy: {},
    on_error: "llm",
    timeout_ms: 15_000,
  };
}
