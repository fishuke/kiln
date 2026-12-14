---
title: Jira
description: Connect Jira Cloud with OAuth, start agent sessions by assigning or mentioning the factory, react to issue events, and create roadmap issues.
owner: docs
section: Code forges and integrations
---

Jira works like Linear in Kiln: issues and comments start or continue work items, updates go back as comments, and the planning agent can create its roadmap in a Jira project.

## Set up

Jira Cloud only.

1. Create an OAuth 2.0 (3LO) app in the Atlassian developer console with the callback URL `<public URL>/oauth/jira/callback` and the scopes `read:jira-work`, `write:jira-work`, `read:jira-user`, `manage:jira-webhook` and `offline_access`. Set `JIRA_CLIENT_ID` and `JIRA_CLIENT_SECRET`.
2. Connect Jira for the workspace. A Jira site admin approves the app. If that is someone else, send them an approval link: it expires in 7 days, and you can resend or revoke it. See [Connections](connections.md#approval-links).
3. Add a Jira webhook pointing at `POST /webhooks/jira?token=<token>` for issue created, issue updated and comment created events, and store the token as `JIRA_WEBHOOK_TOKEN`. Kiln refuses calls that do not carry it, and refuses every call until it is set. Kiln also ignores repeated `X-Atlassian-Webhook-Identifier` values.
4. Set `JIRA_BOT_ACCOUNT_ID` to the Atlassian account ID that represents the factory. Assigning it, or mentioning it, starts an agent session.
5. Add `jira` to the factory's `integrations`, with its projects. A factory uses Linear or Jira, not both:

```yaml
integrations:
  - type: jira
    jira: { projects: [ENG] }
```

For the tracker features below (comments, states, planning), Kiln reads `JIRA_BASE_URL`, `JIRA_API_TOKEN`, `JIRA_PROJECT_KEY` and optionally `JIRA_EMAIL` and `JIRA_BROWSE_BASE_URL`, and calls Jira's REST API v3. The auth depends on the credential: with `JIRA_EMAIL` set, Kiln uses basic auth (`email:token`) against the site in `JIRA_BASE_URL`; with no email, the token is sent as a Bearer, so point `JIRA_BASE_URL` at the `https://api.atlassian.com/ex/jira/<cloudId>` gateway and set `JIRA_BROWSE_BASE_URL` to the site (e.g. `https://your-site.atlassian.net`) for issue links. A service-account API token is a Bearer token for the gateway, so leave `JIRA_EMAIL` unset for one. With `JIRA_CLOUD_ID` and `JIRA_ACCESS_TOKEN` (or the OAuth connection), Kiln can also comment, transition and change labels through the Atlassian API. Jira set up this way counts as connected in the factory wizard and factory settings, which list its projects for you to pick (`GET /api/v1/tracker/scopes`).

## Polling instead of webhooks

Some deployments can only reach out: Kiln connects to Jira, but Jira cannot connect back, so its webhook never arrives. Set `KILN_JIRA_POLL=1` and Kiln reads Jira activity by polling instead, and feeds it into the same pipeline as the webhook, so the events and filters below work the same. Polling is off by default, and the webhook keeps working next to it.

Each poll asks Jira for the issues updated since the last poll, with their changelog, and reads the newest comments of each. A new issue, each changelog entry and each new comment becomes one event, emitted once. Kiln keeps the time of the newest update it saw in its store.

Polling uses the Jira credentials Kiln already has, in this order: `JIRA_BASE_URL` with `JIRA_API_TOKEN` (and `JIRA_EMAIL`), `JIRA_CLOUD_ID` with `JIRA_ACCESS_TOKEN`, then the OAuth connection. Kiln needs outbound access to that address only. When `JIRA_BASE_URL` is the `api.atlassian.com` gateway, set `JIRA_BROWSE_BASE_URL` to the site so that issue links point there.

| Variable | Notes |
| --- | --- |
| `KILN_JIRA_POLL` | `1` turns polling on. Default off. |
| `KILN_JIRA_POLL_INTERVAL_MS` | How often to poll, in milliseconds (default 60000). |
| `KILN_JIRA_POLL_LOOKBACK_MS` | How far the first poll looks back, in milliseconds (default 3600000, one hour). |
| `KILN_JIRA_POLL_PROJECTS` | Comma-separated project keys to read (`ENG,OPS`). Default: every project the credentials can see. |

Polling has limits that the webhook does not:

- An event arrives up to one interval late.
- An event carries the issue as it is when Kiln reads it, not as it was when the change happened. A label filter sees the labels the issue has now.
- One poll reads at most 100 issues. A busier site catches up over the next polls; set `KILN_JIRA_POLL_PROJECTS` to keep the poll small.
- A comment is missed when more than 20 newer comments land on its issue between two polls.

## Starting work

| Event | Fires when |
| --- | --- |
| `agent_session_created` | Someone assigns the factory's account, or mentions it in an issue or comment. |
| `issue_created` | An issue is created. |
| `issue_labeled` | Labels are added. |
| `status_changed` | An issue changes status. `status_id` is the new status. |

Filter on `project_keys`, `labels`, `issue_types` and the team (`team_names`, `team_ids`); sessions also take `keywords` (case-insensitive), and `status_changed` takes `status_ids`. `issue_types` matches the issue type name (`issue.fields.issuetype.name`, such as `Bug` or `Service Issue`), case-insensitively. `team_names` matches the name in the issue's Team field, case-insensitively, and `team_ids` matches the team's id, which stays the same when the team is renamed. An issue with no team never matches a trigger that names teams. See [Automation triggers](../configuration/automation-triggers.md).

`project_keys` takes the project key (`ENG`), not the project name or a board. In the trigger editor, the Projects picker lists the keys of the projects the Jira credentials can see. If it lists nothing, type the key.

```markdown
---
triggers:
  - provider: jira
    event: agent_session_created
    filter:
      project_keys: [ENG]
      keywords: [investigate, fix]
---
```

Only new service issues in one project:

```yaml
triggers:
  - provider: jira
    event: issue_created
    filter: { project_keys: [FNLF], issue_types: ["Service Issue"] }
```

The issue key, such as `ENG-42`, links the work item to the issue. Other comments on that issue continue the work item. Jira events reach every factory that opted in to Jira, so filter on `project_keys`.

## What Kiln does in Jira

- **Updates.** Gate requests, reminders, "Ready to merge" and "Done" are posted as comments.
- **Actions.** Through the Atlassian API Kiln can post comments, transition an issue by status name, and add or remove labels.
- **Replies.** Comments on the issue continue the work item. They decide an open spec or preview gate, answer an open question, steer a running agent, or are added to the conversation. Jira users with an email map to the person with that email; the server's `identities` option (`jira:<user>`) also works. Replies decide a gate only when their author is one of its assignees; see [Who may decide from a reply](../configuration/automations.md#who-may-decide-from-a-reply).
- **States.** At hand-off, Kiln moves the issue through the first transition into the "In Progress" status category. On completion, it uses the first transition into the "Done" category.
- **Duplicates.** Triage reads the project's 20 most recently created issues to spot duplicates.
- **Text.** Kiln writes descriptions and comments in Atlassian Document Format, one paragraph per blank-line-separated block.

## Planning

The [planning agent](../product-owners/planning.md) can create its roadmap in the Jira project: a Task per epic, labeled `epic`, with a Sub-task for each piece of work. Each sub-task has an acceptance criteria checklist and a `factory:<alias>` label.

## Related pages

- [Automations](../configuration/automations.md)
- [Connections](connections.md)
- [Linear](linear.md)
- [Planning](../product-owners/planning.md)
- [How Kiln works](../overview/how-kiln-works.md)
