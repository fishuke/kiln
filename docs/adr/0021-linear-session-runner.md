# ADR-021: Linear session runner: one agent session per issue

Status: Accepted · Date: 2026-12-02 (accepted 2026-12-09 by the owner, fishuke, in [fishuke/kiln#60](https://github.com/fishuke/kiln/pull/60)) · Amends [ADR-009](0009-claude-agent-sdk.md) and [ADR-011](0011-agent-foreman.md) for session work items, and [ADR-018](0018-per-sandbox-egress-rules.md) for open egress

## Context

Kiln replaces Atlas (our Cyrus fork) as the Linear agent. Atlas treats a Linear agent session as one long-lived Claude Code session in one workspace that stays on disk:

- it starts on the issue right away,
- a reply resumes the same session with its memory,
- a comment while it runs is fed into the agent,
- Claude's `AskUserQuestion` becomes a Linear select and the agent waits for the answer,
- "stop" interrupts the agent.

Kiln treats the same issue as a work item that moves through stages (triage, spec, approval, build, verify, hand-off). Each stage is a fresh sandbox and a fresh Claude session, briefed by the foreman. A typical issue takes two to four runs and a spec approval before any code is written, and a follow-up starts cold from a text summary. Users who switch from Atlas see a slower, forgetful agent that asks more.

## Decision

An automation can start **session** work items (`session: true` in its frontmatter). A session work item is one agent working in one sandbox for the life of the task. It skips the foreman, triage, spec, verify, preview and review stages.

- **Turns.** Each request is a turn: a run of the automation's agent. The first turn is the session's request. Each later turn is one reply from the person. A reply while a turn runs is fed into the running agent (steering). A reply while no turn runs starts the next turn.
- **One sandbox per session.** The sandbox outlives its runs. It is lent to each turn and kept between turns, like a Studio chat's workspace (`WorkspaceProvider`). It is destroyed when the task closes or after the factory's idle limit.
- **Claude session resume.** The harness reports Claude's session id. A later turn in the same sandbox passes it as `resume`, so the agent keeps its memory. When the sandbox is gone (restart, idle limit), the turn starts a new sandbox and a new Claude session with the conversation so far.
- **Questions.** The harness answers Claude's `AskUserQuestion` through `canUseTool`: Kiln opens a question gate, posts it to the session (with Linear's select when it has options), waits, and returns the answer to the agent as the tool result. The agent keeps its turn while it waits. A session agent does not get the Kiln MCP `ask_user` tool.
- **After each turn.** Kiln pushes the branch, opens or updates a draft pull request, attaches it to the issue and posts the agent's last message as the session's response. The task waits in `handed_off` for a reply, a merge or a close. A follow-up or subagent run that pushes the branch after the turn also gets the draft pull request when it finishes. A failed open is tried again after 1, 5 and 15 minutes; a new turn or push starts the tries over.
- **Stop and close.** "stop" (or Linear's stop signal) interrupts the running turn. The issue being unassigned, moved to a completed or canceled state, or deleted cancels the task and destroys the sandbox.
- **Prompt.** A session turn gets the issue as the agent sees it in Atlas: the issue fields, every comment thread, attachments downloaded into the sandbox, the repositories it works in and the base branch.
- **Routing.** The first turn picks the repositories: a `[repo=name#branch]` tag, labels, words in the issue, project, team, then a repository without rules. When nothing matches, every repository is checked out and the agent asks which one.
- **Open egress.** A runner may list `*` as its egress: any public host, never private addresses or cloud metadata. This amends ADR-018; a factory opts in through its runner.

Everything else Kiln enforces stays the same:

- runs are in sandboxes (ADR-017),
- the command guard and egress rules come from the factory (ADR-016, ADR-018),
- budgets apply,
- agents never merge or approve (ADR-008).

## Consequences

- The sandbox, guard and egress points above rest on ADR-016, ADR-017 and ADR-018, which are still Proposed. They follow those ADRs as they stand, and change if they change.
- ADR-011's foreman does not run for session work items; foreman factories are unchanged.
- ADR-009's "permission callbacks for later work (#3)" is this ADR's question path.
- A sandbox that stays alive costs memory while a session waits. The factory's idle limit (default 24 hours) bounds it. After the limit, the next reply starts cold from the conversation so far, as follow-ups do today.
- Kiln keeps Claude session files only inside the sandbox. Losing the sandbox loses the memory, not the work: the branch is pushed after every turn.
- A session factory still uses Kiln's audit, redaction, cost tracking and merge gate.

## Amendment: statuses and follow-ups (#56, 2026-12-09)

- **Every channel feeds the session.** A message on the task from any channel (the web, Slack, Linear, the forge) is the session's next message, under the factory's `followUpPermission`. A message to a parked session runs its next turn, unless a gate is still open there or its pull request is closed.
- **Reviews.** A review on the session's pull request is its next message. One submitted on the forge passes `followUpPermission` like any message. One submitted on Kiln's review page is always acted on: that page needs `decide:merge`, which people hold and agents never do, as reviews there are for every task. The forge's review id keeps one review from running twice.
- **Closed pull request.** "Waits in `handed_off` for a reply, a merge or a close" above changes for a pull request closed without merging: the task moves to `blocked` once no turn is running, because nothing is left to merge. Reopening the pull request puts it back in `handed_off`; cancelling ends it. Closing the issue still cancels the task.
- **Shown status.** A session waiting with no open pull request shows **Answered**, not "To merge". Only a merge or a person (Mark done) completes it (ADR-008).

## Amendment (2026-12-09): follow-through

Kiln itself now starts session turns, not only a person's reply (issues 49, 50 and 52). On the engine tick it reads each live session's pull requests and feeds the same session a notice when CI fails on the head commit, when the pull request conflicts with its base, or when it is behind a base that must be up to date. At most 3 notices per pull request and kind, then a person is told. After a merge it watches the merge commit's checks for 45 minutes and starts a new session to fix the base branch when they fail. Kiln never merges, approves, rebases or force-pushes here; the agent commits and Kiln pushes as after any turn.

## Amendment (2026-12-10): waiting for answers (#63)

"The agent keeps its turn while it waits" above is bounded. While a turn waits for a person's answer, the wait counts toward neither the stall limit nor the max run duration. The turn waits up to `KILN_QUESTION_WAIT_MINUTES` (default 60), so an unanswered question does not hold a run slot (the session's sandbox is kept between turns as before); then the agent ends its turn with the question. An answer or decline that arrives when no turn waits for it (the turn was stopped, its wait ran out, or Kiln restarted) is the session's next message and starts its next turn. It is not held to `followUpPermission`, since deciding the question gate already checked who may answer.

## Amendment (2026-12-10): a video for visible changes (#65)

Kiln starts one turn itself for visual proof. When a turn succeeded, changed files people see (HTML, styles, components; tests and stories excluded) and saved no video, and the turn did not end on an open question or a closed pull request, Kiln sends the session one message asking for a video of the change working. Once per task. The video is linked from the pull request under Evidence. This costs one extra, short turn for such tasks.
