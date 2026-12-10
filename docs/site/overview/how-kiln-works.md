---
title: How Kiln works
description: The life of a work item, from intake through triage, spec, build, verify, preview and review to a human merge.
owner: docs
section: Overview
---

Every request becomes a work item that moves through a fixed set of states, from `received` to `complete`, and only a merge or a person's confirmation can complete it.

## Intake

A work item starts when an automation trigger matches an event, for example a GitHub issue labeled `kiln-ready`, a Slack mention of `@webapp`, a Linear agent session, a Jira issue, a schedule or a webhook. It can also start from the API, the CLI (`kiln send`) or the Kiln MCP (`send_task`).

The work item keeps its source: the Slack channel and thread, the issue, or the pull request. Kiln posts updates there. Replies in the same thread or on the same issue continue the same work item instead of starting a new one.

Each work item records the definition SHA it runs under. During a [canary](../measure-and-improve/replay-and-canary.md), some new work items get the candidate definition and the rest get the applied one.

## Simple and advanced factories

A factory is simple or advanced, set by `flow` in `factory.yaml`. New factories are simple unless you pick Advanced when you create one. A factory without `flow` is advanced.

- **Simple** (`flow: simple`). Every request, from any source, is one agent's session: the `IMPLEMENT` agent works on it at once in a sandbox that stays between replies, pushes its branch and keeps a draft pull request up to date after each turn. A follow-up on the run page or a subagent that pushes the branch later opens the pull request too, and the run page lists it under Artifacts. If opening it fails, the task says why and Kiln tries again after 1, 5 and 15 minutes; then it stops and says so, and the next push or message tries again. A reply starts the next turn with the agent's memory. There is no foreman routing, triage, spec, review or approval stop. A member or admin of the factory reviews and merges the pull request. Sessions are described in [ADR-021](https://github.com/fishuke/kiln/blob/main/docs/adr/0021-linear-session-runner.md). After a turn, Kiln keeps watching the session's open pull requests about once a minute. When CI fails on the pull request's latest commit (a check run or a commit status, such as Jenkins; a cancelled check does not count), the same session gets the failing checks and its agent fixes them, at most three times per pull request; then you are told that CI still fails. The same goes for merge conflicts with the base branch, and for a branch that is behind a base that must be up to date before it can merge: you see a short warning on the task, and the agent merges the base in (never a rebase or force push). After the pull request merges, Kiln watches the checks on the merge commit for up to 45 minutes; if they fail, a new session starts to fix the base branch and you get the link. Every session's agent also has built-in workflow skills (implementation, debug, investigate, verify-and-ship); a factory skill with the same name replaces one.
- **Advanced** (`flow: advanced`). The foreman's path below, or a [pipeline](../configuration/pipelines-and-gates.md), with its stages and gates.

Kiln has no approver roles in either flow. Any member or admin of the factory can approve a gate or merge the pull request.

## The foreman's default path

When the factory has no pipeline, or the work item names none, the foreman builds the path:

1. **Triage.** Kiln asks the `triage` decision for the kind (`feature`, `bug`, `chore`, `incident`, `question`) and size (`xs` to `xl`). If both answers have a probability of at least 0.6, Kiln uses them. Otherwise the `TRIAGE` agent classifies the request.
2. **Spec, when needed.** The `foreman-routing` decision answers `needs_spec`. At 0.85 or more, the item gets a spec. At 0.15 or less, it skips the spec. In between, the `FOREMAN` agent decides. If no answer comes back, sizes `m`, `l` and `xl` get a spec.
3. **Build.** The `IMPLEMENT` agent makes the change on a `kiln/<id>-<title>` branch.
4. **Verify.** The `VERIFY` agent checks the change, and Kiln waits for CI to pass. A failure loops back to build, up to 3 times.
5. **Preview.** If a preview provider is configured, Kiln deploys the branch and asks for preview acceptance.
6. **Review.** The `REVIEW` agent reviews the pull request. The review is advisory: `changes_requested` with findings loops back to build, up to 2 times. After that, Kiln posts the remaining findings on the pull request as "Advisory review findings:" and goes on to hand-off.
7. **Hand-off.** Kiln marks the pull request ready, labels it `factory:<alias>`, posts "Ready to merge" to the source thread, and opens a merge gate.

Spec and review are left out when the factory has no `SPEC` or `REVIEW` agent. Without a `VERIFY` agent, the verify stage only waits for CI. Build falls back to a `CUSTOM` agent, then to the foreman. A [pipeline](../configuration/pipelines-and-gates.md) replaces this path with stages you list.

## States

```mermaid
stateDiagram-v2
    [*] --> received
    received --> triaging
    triaging --> planning: spec needed
    triaging --> building: spec skipped
    planning --> awaiting_spec: spec ready
    awaiting_spec --> building: approved
    awaiting_spec --> planning: changes requested
    building --> reviewing
    building --> awaiting_preview
    building --> handed_off
    awaiting_preview --> reviewing: accepted
    awaiting_preview --> building: rejected
    reviewing --> building: changes requested
    reviewing --> handed_off
    handed_off --> building: review comments on the PR
    handed_off --> complete: merged or confirmed
    complete --> [*]
```

Three more states sit beside the main path:

| State | Meaning |
| --- | --- |
| `blocked` | The item is parked. Causes: a gate expired, a stage failed more than its `max_loops`, the build agent failed twice, the budget ran out, or an error stopped the run. Any active state can move here. |
| `cancelled` | A person cancelled the item, or rejected a question gate on a blocked item. Final. |
| `failed` | Reserved for work that cannot continue. The current workflow parks errors as `blocked` instead. A failed item can be retried from `received` or `building`. |

Every transition emits a `work_item.stage_changed` event with `from`, `to` and a reason.

## Statuses in the web app

The Runs list, the task page and the state pills show each task with one status:

| Status | States | Meaning |
| --- | --- | --- |
| Running | received, triaging, planning, building, reviewing | The agents are working. |
| Needs you | awaiting_spec, awaiting_preview, blocked | A gate waits for a person, or the task is parked. The reason shows next to the status. |
| To merge | handed_off, with an open pull request | The agents are done. A person reviews and merges the pull request. |
| Answered | handed_off, with no open pull request | The agent answered or checked something without changing code, or a session waits for its next message. A reply continues it. **Mark done** in the task menu completes it; like confirming a merge, it needs the `decide:merge` permission. |
| Done | complete | Merged, or confirmed by a person. |
| Cancelled | cancelled | A person cancelled it, or it was folded into another task. |
| Failed | failed | The work cannot continue. |

A session task shows its agent in the header, not the foreman: no foreman runs in a session. Stop is offered while work runs. A task that waits for a person is marked done, or cancelled, from the task menu.

In a session, a message from any channel (the web, Slack, Linear, a review in Kiln or on the pull request) starts the next turn, from anyone the factory's [follow-up permission](../developer-tools/tasks-and-runs.md#talking-to-a-run) allows; a review on Kiln's review page (which needs `decide:merge`) always does. A session that Kiln parked, for example after a restart, continues on a message or on **Retry**.

## Where people decide

The factory pauses at gates. Each gate appears in the [inbox](../management/inbox.md) and in the source thread.

| Gate | Opens when | Built-in timing |
| --- | --- | --- |
| Spec approval | The spec is written | Nudge every 24h, park after 72h |
| Preview acceptance | The preview is deployed | Nudge every 24h, park after 72h |
| Question | A stage keeps failing, or the build agent fails twice | None |
| Merge | The pull request is handed off | Nudge every 48h |

Rejecting a spec sends the item back to the spec stage with your feedback. Rejecting a preview sends it back to build.

## Completion

The factory never merges. A run token can push only `kiln/*` branches and cannot approve or merge. Your branch protection and reviewers do the rest. When the pull request merges, GitHub's `pull_request` webhook completes the work item. **Approve** on the merge gate instead marks it complete by human confirmation. **Request changes** on the merge gate, or a follow-up message while the work waits for its merge, sends your note to the agents: the work goes back to the build stage and returns with an updated pull request and a new merge gate. A linked Linear or Jira issue moves to its done state.

New review comments on a handed-off pull request (any review that is not an approval) send the item back to build with the comments as findings.

A pull request closed without merging leaves nothing to merge, so the item moves to `blocked` with the reason once no stage is running. Reopening the pull request puts the item back to waiting for its merge, with the merge gate the close expired. With [GitHub polling](../integrations/github.md) instead of webhooks, the next poll that sees the pull request open again does the same. An item already blocked for another reason keeps that reason. Otherwise cancel the item: work it does after a message would park again, since its pull request stays closed. A change set merged in part stays **To merge** until its last pull request merges.

## Related pages

- [Concepts](concepts.md)
- [Factory agents](../configuration/agents.md)
- [Pipelines and gates](../configuration/pipelines-and-gates.md)
- [Typed decisions](../configuration/decisions.md)
- [Inbox](../management/inbox.md)
