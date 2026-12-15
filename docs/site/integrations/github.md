---
title: GitHub
description: Start work from GitHub issues and comments, get pull requests with evidence back, and complete work items on merge.
owner: docs
section: Code forges and integrations
---

GitHub is both a source of work and the place where Kiln delivers it: issues and comments start work items, Kiln opens pull requests on `kiln/*` branches, and a person's merge completes the work.

## Set up

### One click from the web app

An admin opens **Integrations → GitHub** and clicks **Create GitHub App**, optionally naming an organization. GitHub shows the app Kiln asks for (the permissions, events and webhook below); click **Create**. GitHub gives the app's private key and webhook secret to the Kiln server, and Kiln takes you to install the app on the repositories you pick. When you come back, GitHub is connected and Kiln uses the app from then on, without a restart.

This needs `KILN_PUBLIC_URL` (GitHub calls it) and `KILN_SECRET_KEY` (the key is stored encrypted with it). The key is kept apart from secrets: no agent can ask for it by name. `POST /api/v1/connections/github/app-manifest` returns the manifest and the URL to post it to; `GET /api/v1/connections/github/app` shows the app. Environment variables, below, take precedence.

### By hand

1. Create a GitHub App (Settings → Developer settings → GitHub Apps) with these repository permissions: Contents, Issues, Pull requests and Checks read and write, Commit statuses and Metadata read. Without Commit statuses, Kiln still works but does not see CI that reports through statuses (such as Jenkins).
2. Set its webhook URL to `POST /webhooks/github` with a secret, and subscribe to Issues, Issue comment, Pull request, Pull request review, Pull request review comment, Check suite, Check run, Status, Workflow run and Push.
3. Give Kiln the app's credentials and install the app on your organization:

| Variable                                   | Notes                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| `GITHUB_APP_ID`                            | The app's ID.                                                                                     |
| `GITHUB_APP_PRIVATE_KEY`                   | The app's private key, as PEM (`\n` escapes are fine) or base64.                                  |
| `GITHUB_APP_INSTALLATION_ID`               | The installation on your organization. Kiln mints a short-lived installation token for each call. |
| `GITHUB_APP_SLUG`                          | Lets Kiln link to the install page and recognize its own `<slug>[bot]` events.                    |
| `GITHUB_WEBHOOK_SECRET`                    | The webhook secret. Without it (or a GitHub App created in Kiln), Kiln refuses GitHub webhooks.   |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | The app's OAuth credentials, for people to link their GitHub accounts.                            |

A plain `GITHUB_TOKEN` still works instead of an app. You can also connect GitHub from the API; see [Connections](connections.md).

4. List the repositories in `factory.yaml` under `repositories`.
5. Protect `main`: require reviews and status checks, and do not let Kiln's identity bypass them.

Kiln verifies `X-Hub-Signature-256` on every call and ignores repeated `X-GitHub-Delivery` IDs.

Connect more accounts and organizations with **Add a GitHub account or organization** in the same panel: each gets its own private app, and Kiln uses the app installed on each repository's owner (`GET /api/v1/connections/github/apps` lists them). An app created by mistake can be removed with the trash button next to it (`DELETE /api/v1/connections/github/apps/{slug}`): Kiln forgets its key and stops using it, and you delete the app itself on GitHub. A public app installed on several accounts works the same way. A sandbox never gets the app's own credentials: it clones and pushes with an installation token limited to that one repository (contents write, metadata read) that expires within the hour. For reading issues, pull requests and checks with `gh`, the agent also gets a read-only installation token for the run's repositories (contents, issues, pull requests, checks, actions and metadata: read, plus Dependabot alerts: read where the installation granted it) as `GH_TOKEN` (github.com, GHE.com) or `GH_ENTERPRISE_TOKEN` (Enterprise Server), with `GH_HOST` set to your GitHub. With a personal token (`GITHUB_TOKEN`) instead of an app, agents get no token for `gh`. Protect your default branch, because contents write can push to any branch that is not protected.

Apps created from Kiln ask for Dependabot alerts (read) and the `dependabot_alert` event, so a [CVE factory](../developer-tools/cli.md) (`kiln init --template cve`) can list a repository's alerts with `gh api`. An app created before that keeps working without them: add **Dependabot alerts: Read-only** in the app's settings on GitHub and accept the new permission on each installation.

Studio pushes the same way. Each push asks for a fresh token for the App's one repository, and every push is in the audit log. An imported App pushes only its `studio/<app id>` branch. It pushes the default branch only in Cowboy mode, when a team owner or admin turned on default-branch pushes in the App's policy and no factory uses the repository. To let Studio create a repository for a template App on its first push, give the app **Administration: read and write** on the organization. Without it, template Apps aren't pushed.

### GitHub Enterprise Server and GHE.com

Set `GITHUB_URL` to your server's web address, for example `GITHUB_URL=https://github.acme.test`. Kiln then uses that server for everything it does on GitHub: cloning and pushing `kiln/*` branches, pull requests, comments and checks, GitHub App installation tokens, the merge gate, creating and installing the app from the web app, GitHub login, and linking people's GitHub accounts. The API defaults to `<GITHUB_URL>/api/v3`; set `GITHUB_API_URL` only if yours lives elsewhere.

GitHub Enterprise Cloud with data residency works the same way: set `GITHUB_URL=https://acme.ghe.com` and Kiln calls its API at `https://api.acme.ghe.com`. Organizations on github.com need no setting. On GHE.com the built-in `github` MCP server uses the tenant's endpoint, `https://copilot-api.acme.ghe.com/mcp`. Enterprise Server has no hosted MCP endpoint; add the self-run `github-mcp-server` with `GITHUB_HOST` as a team MCP server instead. Without `GITHUB_URL`, Kiln uses github.com.

Create the app (or token) on that server, not on github.com. On GitHub Enterprise an app's pages live under its owner (`/apps/<owner>/<slug>`), so Kiln links there; an app created from Kiln knows its owner, and one set up by hand needs `GITHUB_APP_OWNER` too. GitHub Enterprise refuses a private app that asks for organization permissions, so the app Kiln creates there is public, which means other accounts in your enterprise can install it. With the egress proxy, add the server's host to `KILN_EGRESS_ALLOW` so sandboxes can clone and push.

### Polling instead of webhooks

Some deployments can only reach out: Kiln connects to GitHub, but GitHub cannot connect back, so it never delivers inbound webhooks. Set `KILN_GITHUB_POLL=1` and Kiln reads GitHub activity by polling instead, over the same outbound GitHub App connection, and feeds it into the same pipeline a webhook would. It needs a GitHub App (the webhook path is unaffected, and polling is off by default).

Each poll reads, per installation and repository, the issues, pull requests, issue and pull-request-review comments, reviews and labels added to issues that changed since the last poll (REST `since` with conditional requests). Labels come from the repository's issue events, so an **Issue labeled** trigger fires for a label added later and for one set when the issue was opened. It keeps a per-repository cursor in the store and emits each issue, comment, pull request, review and label once; a re-poll, or a webhook that also arrives, is dropped by the same delivery dedupe the webhook uses.

| Variable                        | Notes                                                                  |
| ------------------------------- | ---------------------------------------------------------------------- |
| `KILN_GITHUB_POLL`              | `1` turns polling on. Default off.                                     |
| `KILN_GITHUB_POLL_INTERVAL_MS`  | How often to poll the repositories of active factories, in milliseconds (default 60000). |
| `KILN_GITHUB_POLL_LOOKBACK_MS`  | How far the first poll of a repository looks back, in milliseconds (default 3600000, one hour). |

Repositories that active factories work on, or keep their definition in, are polled every interval. Other repositories the App can reach are polled every 30 minutes, so limit the App's installation to the repositories you need.

Polling shares the App installation's hourly rate limit with the rest of Kiln. When less than 20% of it is left, Kiln stops polling that organization until the limit resets, so it can still open pull requests; the audit log shows `github_poll.paused`. On GHE.com most conditional requests count against the limit, because the lists contain signed avatar URLs that change. If polling pauses often, raise `KILN_GITHUB_POLL_INTERVAL_MS`.

The first poll of a repository looks back one hour by default — widen `KILN_GITHUB_POLL_LOOKBACK_MS` to sweep up activity from while webhooks were never arriving; from then on Kiln follows the stored cursor. Webhooks stay the default where they can be delivered — they are immediate, where polling adds up to one interval of delay. See [ADR-023](../../adr/0023-github-polling.md).

## Mention the factory

Mention `@kiln-factory` in a new issue, pull request, comment or review. Edits and mentions inside code blocks are ignored.

- **With a `factory:<alias>` label**, the mention goes to that factory.
- **Without a label**, Kiln looks for factories whose `repositories` include the repo. With exactly one, it adds that factory's label and starts the work. With several, it comments asking you to add one of their labels and mention `@kiln-factory` again. With none, it comments that no factory works on the repo yet.

Kiln creates the `factory:<alias>` label on the factory's repositories whenever its definition is applied. Deleting the factory (`DELETE /api/v1/factories/<id>`, Admin role) removes the label again, cancels its open work and deletes its managed webhooks.

The default mentions template routes on both, and you can change the handle or label it filters on:

```markdown
---
triggers:
  - provider: github
    event: issue_mentioned
    filter: { mentioned: [kiln-factory], labels: ["factory:webapp"] }
  - provider: github
    event: issue_assigned
    filter: { assignees: [kiln-factory], labels: ["factory:webapp"] }
---
```

## Starting work

Add an automation for the events you want:

```markdown
---
triggers:
  - provider: github
    event: issue_labeled
    filter:
      repos: [acme/web]
      labels: [kiln-ready]
---

Take the labeled issue through the factory.
```

GitHub triggers cover issues (`issue_created`, `issue_labeled`, `issue_assigned`, `issue_commented`, `issue_mentioned`), pull requests (`pull_request_opened`, `_ready`, `_reopened`, `_labeled`, `_assigned`, `_synchronized`, `_enqueued`, `_dequeued`, `_review_requested`, `_review_submitted`, `_commented`, `_mentioned`, `_merged`, `_closed`), CI (`check_suite_completed`, `check_suite_rerequested`, `check_run_rerequested`, `commit_status`, `workflow_run_completed`) and `push`. The full list of events and filter keys is in [Automation triggers](../configuration/automation-triggers.md).

- One delivery can produce several events. A comment with a mention is both `issue_commented` and `issue_mentioned`; an automation that listens to both still fires once.
- `skip_bots` defaults to `all`: events from bots never start work. Use `self` to skip only Kiln's own app, or `none`. Admitting Kiln's own events can cause loops.
- On check suite and workflow run events, `number` is the linked pull request.

## What Kiln does on GitHub

- **Branches.** Each work item gets one branch, `kiln/<id>-<title-slug>`. Kiln pushes it with the run's token, which can push only `kiln/*` branches.
- **Spec pull request.** When the work needs a spec, Kiln opens a draft pull request with the spec and the acceptance criteria as a checklist.
- **Pull request title and body.** The implement agent writes them: a conventional commit title and a Why / What / Verification description. Kiln adds the evidence (screenshots and videos) and links the work item, the source and the tracker issue below it. When the agent reports none, the title is the request's and the body is the request with its acceptance criteria.
- **Screenshots in the pull request.** Kiln puts each screenshot a run saved on the `kiln/evidence` branch of the repository and shows it in the description under Evidence. A `before` and `after` pair (named as on the [review page](../management/inbox.md)) is shown side by side. The branch shares nothing with your code and is never the pull request's branch, so the diff stays clean. Everyone who can read the repository can see the pictures. A video, a picture over 5 MB, more than 8 pictures for one task, or a failed upload stays a link to Kiln; you can delete the branch at any time, and old descriptions then show broken pictures.
- **CI.** The verify stage waits for check runs on the branch. Failures, cancellations and timeouts loop the work back to build.
- **Preview card.** With a preview provider, Kiln comments a card with the preview URL, test counts and one video link per acceptance criterion.
- **Review findings.** Findings that need a person's judgment are posted as a comment.
- **Ready for review.** When the build stage succeeds, Kiln opens the pull request, or takes the spec pull request out of draft.
- **Attribution.** When Kiln opens a pull request, it posts one comment, never twice: which factory opened it, for whom, from where, a link to the task, and that mentioning `@kiln-factory` on the pull request sends it follow-up work.
- **Hand-off.** Kiln adds the label `factory:<alias>` and posts "Ready to merge" with the pull request link where the work started, for example on the source issue.

## After hand-off

- **Merge.** When a person merges the pull request, the `pull_request` webhook completes the work item and closes its open gates.
- **Review comments.** A submitted review that is not an approval sends the work item back to build, with the review text as findings.
- **Comments.** Comments on the source issue or the pull request decide an open spec or preview gate, answer an open question, steer a running agent, or are added to the work item's conversation. Map GitHub logins to people with the server's `identities` option (`github:<login>`). Replies decide a gate only when their author is one of its assignees; see [Who may decide from a reply](../configuration/automations.md#who-may-decide-from-a-reply).

## Config repos

A factory's definition can live in a GitHub repository. Merges to its branch apply the new definition when Kiln receives the `push` webhook, so install the app on the config repo too. See [Definitions as code](../configuration/definitions-as-code.md#config-repos-on-github).

### The kiln/factory-config check

On pull requests to a config repo, Kiln reads the head commit, validates it and dry-runs the apply: missing runners and routers, schema errors and alias names that do not resolve all fail the check. The summary counts what would be created, updated and deleted. When nothing in the definition changed, the check passes right away.

- The check is named `kiln/factory-config`, or `kiln/factory-config (<dir>)` when the definition lives in a subdirectory.
- Require it in branch protection to block broken definitions.
- `github.factoryConfigChecks` in `factory.yaml` chooses which pull requests get it: `main` (default) checks only pull requests to the production branch, `all` checks every base branch.

## Related pages

- [Automations](../configuration/automations.md)
- [Automation triggers](../configuration/automation-triggers.md)
- [Connections](connections.md)
- [How Kiln works](../overview/how-kiln-works.md)
- [Previews](previews.md)
- [Definitions as code](../configuration/definitions-as-code.md)
- [Architecture and security](../infrastructure/architecture-and-security.md)
