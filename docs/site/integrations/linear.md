---
title: Linear
description: Start work from Linear agent sessions and issue events, report progress in the session, and let the planning agent create issues with acceptance criteria.
owner: docs
section: Code forges and integrations
---

Linear can start work items, receives the factory's updates as comments on the issue, and is where the planning agent creates roadmap issues.

## Set up

1. Create an OAuth application in Linear (Settings → API) with the redirect URL `<public URL>/oauth/linear/callback` and set `LINEAR_CLIENT_ID` and `LINEAR_CLIENT_SECRET`. Kiln asks for `actor=app`, so the factory appears in Linear as an app you can assign, mention and delegate to.
2. Enable the app's webhook to `POST /webhooks/linear` for Issues, Comments and Agent session events, and store its signing secret as `LINEAR_WEBHOOK_SECRET`. Kiln checks the `Linear-Signature` header, refuses every call until the secret is set, and ignores repeated `Linear-Delivery` IDs.
3. Connect Linear once for the workspace. See [Connections](connections.md). Instead of the OAuth flow you can set `LINEAR_ACCESS_TOKEN` to an app token.
4. Add `linear` to the factory's `integrations`, with the teams it works in:

```yaml
integrations:
  - type: linear
    linear: { teams: [Engineering] }
```

A factory uses Linear or Jira, not both.

To limit who can start work from Linear, list people by Linear user id, email or name. `allowUsers` lets only them in, and `blockUsers` keeps them out. Without either list, everyone in the factory's teams can. When someone who is not allowed delegates or mentions the factory in an agent session, no work starts and the session tells them why:

```yaml
integrations:
  - type: linear
    linear: { teams: [Engineering], allowUsers: [ann@acme.com, Bob Smith] }
```

For the tracker features below (comments, states, planning), Kiln also reads `LINEAR_API_KEY` and `LINEAR_TEAM_ID`.

## Starting work

| Event | Fires when |
| --- | --- |
| `agent_session_created` | Someone assigns, mentions or delegates to the factory's app. |
| `issue_created` | An issue is created. |
| `issue_assigned` | An issue gets an assignee. |
| `issue_labeled` | A label is added. |
| `issue_state_changed` | An issue moves to another workflow state. |
| `comment_created` | A comment is added. |

Filter on `team_ids`, `project_ids`, `state_ids`, `assignee_ids`, `creator_ids`, `labels`, `mentioned_user_ids`, `keywords` (sessions) and `issue_ids` (comments). `teams`, `projects`, `states` and `issues` take names (or issue numbers) instead of IDs; Kiln resolves them when you apply the definition and rejects names it does not know. See [Automation triggers](../configuration/automation-triggers.md).

```markdown
---
triggers:
  - provider: linear
    event: agent_session_created
    filter: { teams: [Engineering] }
---
```

The factory's own activity in Linear never triggers automations.

Listening to both `agent_session_created` and `comment_created` can start two runs for one mention. Use sessions for routing and comments for follow-ups.

## Agent sessions

A session's work item starts from what the person asked: the comment that started the session followed by the issue description, or Linear's prompt context when there is no comment. Kiln works on Linear's own branch name for the issue, so Linear links the branch and the pull request to the issue.

When work starts from a session, Kiln keeps the session up to date:

- a thought right after the session is created, and one each time the work moves to another stage. A blocked task says why ("Blocked: …"),
- every agent run's work as it happens: what the agent says and thinks as thoughts, each tool call as an action with its main argument (the file, command, pattern or URL) and a short result, and errors, including why a run failed,
- the factory's messages (questions, gate requests, "Ready to merge") as responses. A question with one single-select question (an agent's `ask_user` with options) is asked with Linear's select signal instead: the person picks an option, and the pick answers the question,
- an action and an attachment on the issue when the pull request opens.

Run activity is posted in the order the run produced it. Long text is shortened, secrets are redacted as in the run log, and a failure to reach Linear never fails the run. Bookkeeping events, such as queueing, costs and steering, are not posted.

Replies in the session continue the same work item. A reply on a task that is complete, cancelled or failed gets a response that says the task is closed. When no automation takes a new session, the session gets a response that says so.

## Session automations

An automation with `session: true` works a Linear session the way one person with a coding agent would ([ADR-021](../../adr/0021-linear-session-runner.md)):

```markdown
---
agent: implement
session: true
triggers:
  - provider: linear
    event: agent_session_created
---
```

- One agent works the request at once. There is no triage, spec or review run first. When `agent` names a foreman, the factory's implementer does the work.
- The first turn's prompt is the issue as the agent sees it: its fields, assignee and labels, every comment thread, and the repository. Images and files uploaded to the issue or its comments are downloaded into `.kiln/attachments/`. The agent also gets instructions to keep a task list and to end each turn with the answer, the pull request link or a question.
- The agent asks with Claude's `AskUserQuestion`. Kiln's own `ask_user` tool is not offered in a session. The run waits for the answer, up to `KILN_QUESTION_WAIT_MINUTES` (60), and the wait does not count toward its stall or time limits. After that the agent ends its turn with the question. An answer or decline that comes after the turn ended (it was stopped, the wait ran out, or Kiln restarted) starts the session's next turn. Anyone who may answer the question may do so, whatever the factory's `followUpPermission`.
- A change people can see (pages, styles, components) comes with a short video of it working. The agent is told to record one with Playwright and save it in `.kiln/artifacts/`. When a turn changed such files (`.html`, `.css`, `.scss`, `.sass`, `.less`, `.jsx`, `.tsx`, `.vue`, `.svelte`, `.astro`, not tests or stories) without saving a video, Kiln asks once per task, in the same session, and the next turn's video is linked from the pull request under **Evidence**. That is one extra, short turn, billed like any other. Kiln does not ask when the turn ended on an open question or the pull request was closed.
- The same request asks for two screenshots of the same view, `before-<what>.png` and `after-<what>.png`. The agent is told to do the same steps before both and to capture the part of the page that changed, so the fix is the only difference and it is readable. The review page shows them side by side.
- When a turn ends with a pull request and nothing else is queued, Kiln opens a review for it in the requester's inbox, with links to the pull request and to Kiln's review page. Approve marks the task done; Request changes starts the session's next turn. A new turn replaces the review with a fresh one when it ends.
- A turn that fails before there is a pull request stops the task and shows the reason (for example, refused model credentials). It is not handed off for review. Retry runs the same request again, and a message adds to it.
- The first turn picks the repositories, in this order:
  1. a tag in the description: `[repo=web]`, `[repo=web#release]` (with a base branch), or `repos=api,web`,
  2. the issue's labels, matched against each repository's `routing.labels`,
  3. words in the title and description: a repository's name, its `routing.keywords` and its labels,
  4. the issue's project (`routing.projects`), then its team key (`routing.teams`),
  5. the first repository without routing rules.

  When nothing matches, every repository is checked out, and the agent asks which one to work in. Several matches make a change set, with one pull request per repository. The branch starts from the tag's base branch, else the parent issue's branch, else the default branch, and each pull request targets that same base.
- The agent works in turns. After each turn, Kiln pushes the branch, opens or updates a draft pull request, and posts the agent's answer with the pull request link. Then the task waits in Handed off.
- A reply during a turn goes into the running turn. A reply after a turn starts the next turn in the same sandbox, and Claude resumes its own session. The new turn's prompt holds only the new messages.
- If the sandbox is gone (a restart, or 24 hours without a message), the next turn starts in a new sandbox with the issue, every comment, and the new messages to address.
- A question the agent asks is a question in the session. The agent waits for the answer for up to 7 days.
- `stop` (Linear's stop button or the word) stops the running turn. The task waits for the next message.
- A review on the session's pull request is the next message in the session, so the agent addresses it in a new turn.
- In the session, the agent's messages are thoughts, and each tool call is an action with its result. A todo list or task (`TodoWrite`, `TaskCreate`, `TaskUpdate`) shows as a checklist thought: ✅ done, 🔄 in progress, ⏳ to do. `AskUserQuestion` shows only as its question. The turn's last message is the response; it is not posted twice. Kiln's own stage thoughts ("Building", "Reviewing") are not posted for a session; a blocked session still says why.
- One Linear session is one task. When several session automations match, the one whose trigger filters on `labels` goes first. Use that to pick an agent and a model per label, for example a `debugger` agent for issues labeled Bug:

  ```markdown
  ---
  agent: debugger
  model: claude-opus-5-5
  session: true
  triggers:
    - provider: linear
      event: agent_session_created
      filter:
        labels: [Bug]
  ---
  ```
- When the issue moves to Done, the task completes. When it is canceled, or Kiln is unassigned, the task is cancelled. In both cases the sandbox is destroyed.

Routing rules live on the factory's repositories:

```yaml
repositories:
  - owner: acme
    name: api
    routing: { labels: [backend], keywords: [graphql], teams: [API] }
  - owner: acme
    name: web
    routing: { labels: [frontend], projects: [Storefront] }
```

## What Kiln does in Linear

- **Updates.** Gate requests, reminders, "Ready to merge" and "Done" are posted as comments on the issue.
- **Replies.** Comments on the issue continue the work item. A comment starting with `approve` or `reject` decides an open spec or preview gate, and other text answers an open question, steers a running agent, or is added to the conversation. Linear users with an email map to the person with that email; the server's `identities` option (`linear:<user>`) also works. Replies decide a gate only when their author is one of its assignees; see [Who may decide from a reply](../configuration/automations.md#who-may-decide-from-a-reply).
- **States.** At hand-off, Kiln moves the issue to the team's first `started` state. When the work completes, it moves it to the first `completed` state. To use your own workflow states, name them in the factory's Linear settings. Kiln then moves issues that came from Linear to those states by name, and tells the requester if a name does not exist on the team:

  ```yaml
  integrations:
    - type: linear
      linear: { teams: [Engineering], states: { handoff: "UAT Test", done: Released } }
  ```
- **Duplicates.** Triage reads the team's 20 most recent issues to spot duplicates.

## Planning

The [planning agent](../product-owners/planning.md) creates its roadmap in Linear: one issue per epic, with a sub-issue for each piece of work. The epic is labeled `epic`. Each sub-issue has an "Acceptance criteria" checklist, a `factory:<alias>` label and a "Factory: @<alias>" line. Kiln looks labels up by name and creates any that are missing on the team.

## Related pages

- [Automations](../configuration/automations.md)
- [Connections](connections.md)
- [Planning](../product-owners/planning.md)
- [Jira](jira.md)
- [How Kiln works](../overview/how-kiln-works.md)
