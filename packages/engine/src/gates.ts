import { BUILTIN_DECISIONS, runDecision } from "@kiln/decide";
import type { Gate as GateDef } from "@kiln/schema";
import { KilnError } from "./errors";
import type { Kiln } from "./kiln";
import { C, newId, type Gate, type GateKind, type WorkItem } from "./types";

const UNITS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000 };
export function durationMs(s: string): number {
  const m = /^(\d+)(m|h|d)/.exec(s);
  if (!m) throw new Error(`bad duration ${s}`);
  return Number(m[1]) * UNITS[m[2]!]!;
}

export const BUILTIN_GATES: Record<string, GateDef> = {
  "spec-approval": { kind: "approval", approvers: ["requester"], evidence: ["spec", "open_questions"], nudge: "24h", expire: "72h -> park" },
  "preview-acceptance": { kind: "preview", approvers: ["requester"], evidence: ["preview", "videos"], nudge: "24h", expire: "72h -> park" },
  merge: { kind: "merge", approvers: ["requester"], nudge: "48h" },
};

/** `override`: the caller checked that `by` may decide any gate of this factory (a factory admin, or the server itself). */
export type Decision = { decision: "approve" | "reject" | "answer"; answer?: string; by: string; via: string; override?: boolean };

export class GateService {
  private readonly waiters = new Map<string, ((g: Gate) => void)[]>();

  constructor(private readonly k: Kiln) {}

  get(id: string) {
    return this.k.store.get<Gate>(C.gates, id);
  }

  list(filter: { workItemId?: string; state?: Gate["state"]; factory?: string; assignee?: string } = {}) {
    return this.k.store.list<Gate>(
      C.gates,
      (g) =>
        (!filter.workItemId || g.workItemId === filter.workItemId) &&
        (!filter.state || g.state === filter.state) &&
        (!filter.factory || g.factory === filter.factory) &&
        (!filter.assignee || g.assignees.includes(filter.assignee)),
    );
  }

  resolveAssignees(approvers: string[], wi: WorkItem): string[] {
    const out = new Set<string>();
    for (const a of approvers) {
      if (a === "requester") out.add(wi.requester);
      // Kiln has no approver roles; a leftover `role:<name>` from an older definition names nobody.
      else if (!a.startsWith("role:")) out.add(a);
    }
    if (!out.size) out.add(wi.requester);
    return [...out];
  }

  async open(input: {
    workItem: WorkItem;
    kind: GateKind;
    name: string;
    title: string;
    question?: string;
    def?: GateDef;
    evidence?: { label: string; url: string }[];
    runId?: string;
    command?: string;
    assignees?: string[];
    questions?: Gate["questions"];
  }): Promise<Gate> {
    const now = this.k.clock.now();
    const def = input.def ?? BUILTIN_GATES[input.name];
    const [expireIn, expireAction] = (def?.expire ?? "").split(" -> ");
    const gate: Gate = {
      id: newId("gate"),
      workItemId: input.workItem.id,
      factory: input.workItem.factory,
      kind: input.kind,
      name: input.name,
      title: input.title,
      question: input.question,
      assignees: input.assignees ?? this.resolveAssignees(def?.approvers ?? ["requester"], input.workItem),
      evidence: input.evidence ?? [],
      state: "open",
      openedAt: now.toISOString(),
      nudges: 0,
      nudgeEveryMs: def?.nudge ? durationMs(def.nudge) : undefined,
      expireAt: expireIn ? new Date(now.getTime() + durationMs(expireIn)).toISOString() : undefined,
      expireAction: (expireAction as Gate["expireAction"]) ?? (expireIn ? "park" : undefined),
      runId: input.runId,
      command: input.command,
      ...(input.questions?.length ? { questions: input.questions } : {}),
    };
    const urgency = await runDecision("inbox-urgency", BUILTIN_DECISIONS["inbox-urgency"]!, { kind: gate.kind, title: gate.title, age_hours: 0 }, this.k.decide).catch(() => undefined);
    gate.urgency = typeof urgency?.answers.urgency === "number" ? urgency.answers.urgency : gate.kind === "question" ? 0.7 : 0.5;
    this.k.store.put(C.gates, gate);
    this.k.bus.publish("gate.opened", { gateId: gate.id, workItemId: gate.workItemId, kind: gate.kind, assignees: gate.assignees });
    const select = gate.questions?.length === 1 && gate.questions[0]!.type === "single_select" ? gate.questions[0] : undefined;
    await this.k.notify(input.workItem, `${gate.title}${gate.question ? `\n${gate.question}` : ""}\nDecide: ${this.k.link(`/inbox/${gate.id}`)}`, { question: select });
    return gate;
  }

  /**
   * Kiln has no approver roles: a gate's assignees, and any member or admin of its factory, decide it.
   * A gate without assignees is decided by anyone who can reach it.
   */
  mayDecide(gate: Pick<Gate, "assignees"> & { factory?: string }, by: string): boolean {
    if (gate.assignees.length === 0 || gate.assignees.includes(by)) return true;
    const user = this.k.users.byEmail(by) ?? this.k.users.get(by);
    return Boolean(gate.factory && user && this.k.teams.factoryRole(user.id, gate.factory));
  }

  /** Approve, reject or answer from any surface (web, Slack, MCP, CLI): one code path, one result. */
  async decide(id: string, d: Decision): Promise<Gate> {
    const gate = this.get(id);
    if (!gate) throw new Error(`unknown gate ${id}`);
    if (gate.state !== "open") return gate;
    if (!d.override && !this.mayDecide(gate, d.by)) throw new KilnError("not_authorized", `only the gate's assignees (${gate.assignees.join(", ")}) or the factory's members can decide "${gate.title}"`);
    const wi = this.k.workflow.get(gate.workItemId);
    if (d.decision === "answer" && gate.kind !== "question") throw new Error("only question gates take answers");
    const next: Gate = {
      ...gate,
      state: d.decision === "approve" ? "approved" : d.decision === "reject" ? "rejected" : "answered",
      decision: d.decision,
      answer: d.answer,
      decidedBy: d.by,
      decidedVia: d.via,
      decidedAt: this.k.clock.now().toISOString(),
    };
    this.k.store.put(C.gates, next);
    if (wi) this.k.workflow.touch(wi.id, d.by, `${d.decision}d ${gate.title}${d.answer ? `: ${d.answer}` : ""}`);
    this.k.bus.publish("gate.decided", { gateId: id, workItemId: gate.workItemId, decision: d.decision, by: d.by });
    this.k.audit(d.by, `gate.${d.decision}`, id, { via: d.via, answer: d.answer });
    for (const w of this.waiters.get(id) ?? []) w(next);
    this.waiters.delete(id);
    if (!gate.command) void this.k.workflow.onGateDecided(next);
    return next;
  }

  wait(id: string, timeoutMs: number): Promise<Gate | undefined> {
    const g = this.get(id);
    if (g && g.state !== "open") return Promise.resolve(g);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(undefined), timeoutMs);
      const list = this.waiters.get(id) ?? [];
      list.push((gate) => {
        clearTimeout(t);
        resolve(gate);
      });
      this.waiters.set(id, list);
    });
  }

  /** Nudge reminders and expiry, driven by the clock. */
  async tick() {
    const now = this.k.clock.now();
    for (const g of this.list({ state: "open" })) {
      const wi = this.k.workflow.get(g.workItemId);
      if (g.expireAt && new Date(g.expireAt) <= now) {
        if (g.expireAction === "approve" || g.expireAction === "reject") {
          await this.decide(g.id, { decision: g.expireAction, by: "kiln:expiry", via: "timer", override: true });
        } else {
          this.k.store.put(C.gates, { ...g, state: "expired", decidedAt: now.toISOString(), decidedBy: "kiln:expiry" });
          if (wi) this.k.workflow.park(wi.id, `${g.title} expired without a decision`);
        }
        continue;
      }
      const last = new Date(g.lastNudgeAt ?? g.openedAt).getTime();
      if (g.nudgeEveryMs && now.getTime() - last >= g.nudgeEveryMs) {
        this.k.store.put(C.gates, { ...g, nudges: g.nudges + 1, lastNudgeAt: now.toISOString() });
        this.k.bus.publish("gate.nudged", { gateId: g.id, workItemId: g.workItemId });
        if (wi) await this.k.notify(wi, `Reminder: ${g.title} is waiting on ${g.assignees.join(", ") || "you"}. ${this.k.link(`/inbox/${g.id}`)}`);
      }
    }
  }

  /** Open gates ordered for a person: most urgent first, then oldest. */
  inbox(assignee?: string): Gate[] {
    return this.list({ state: "open" })
      .filter((g) => !assignee || g.assignees.includes(assignee) || g.assignees.length === 0)
      .sort((a, b) => (b.urgency ?? 0) - (a.urgency ?? 0) || a.openedAt.localeCompare(b.openedAt));
  }
}
