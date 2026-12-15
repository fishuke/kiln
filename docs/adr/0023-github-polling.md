# ADR-023: Learn about GitHub activity by polling when inbound webhooks can't be delivered

Status: Proposed · Date: 2026-12-04 · Relates to [ADR-008](0008-humans-merge.md)

## Context

Kiln learns about GitHub activity — new issues and pull requests, issue and pull-request-review comments, and reviews — from the webhook GitHub delivers to `POST /webhooks/github`. The route verifies the signature, normalizes the delivery into internal events with `normalizeGitHubEvents`, routes `@kiln-factory` mentions, and hands the events to `automations.handle`, which dedupes by delivery id and starts or continues work.

Some deployments sit behind a corporate network that permits only outbound connections: Kiln can reach GitHub, but GitHub can never reach Kiln. There the webhook is never delivered, so Kiln learns nothing, even though it already talks to GitHub outbound through its GitHub App (a JWT and short-lived installation tokens).

An inbound tunnel or relay would move the webhook, but it adds a component to run and secure, and widens the network's inbound surface — the thing the network is designed to forbid. Kiln already has the outbound credential and the REST endpoints (`since` on issues and comments, pulls sorted by update time, per-PR reviews) to read the same activity itself.

## Decision

- A poller reads GitHub activity over the existing outbound GitHub App connection and feeds it into the **same** downstream path the webhook uses — `routeGitHubMentions` then `automations.handle` — rather than a parallel one. It is behind `KILN_GITHUB_POLL` (default off), so webhook-driven installs are unchanged.
- The external surface is one interface in `packages/integrations` with a Fake (`GitHubActivityApi` / `HttpGitHubActivity` / `FakeGitHubActivity`), reusing the existing `HttpGitHubAppAuth` for repository enumeration and per-owner installation tokens. The orchestration lives in the engine (`GitHubPoller`) and runs from `kiln.tick()` on its own interval.
- Each poll reads, per installation and repository, the issues, pull requests, issue and review comments, reviews and issue events (labels added to issues, #91) changed since the last poll, using REST `since` and conditional requests (ETag / `If-None-Match`) to stay cheap, and synthesizes the webhook-shaped payloads `normalizeGitHubEvents` already understands.
- Polling leaves room in the rate limit (#95). Repositories of active factories are read every interval, other reachable repositories every 30 minutes, and polling an owner pauses until the reset once less than 20% of its limit is left. Conditional requests alone are not enough: GHE.com puts signed, changing avatar URLs in list responses, so the ETag of a non-empty list changes and the request counts.
- Runtime state only: a per-repository cursor (last-seen update times and ETags) lives in the Store (`github_poll_cursors`); time comes from the injected `Clock`, never `Date.now()`.
- Exactly once: every synthesized delivery carries a deterministic id derived from the resource's own id (`poll:gh:issue_comment:<id>`, …), so a re-poll — or a webhook that also arrives for the same resource — is dropped by the delivery dedupe in `automations.handle`. The per-stream cursor additionally keeps an unchanged repository from re-emitting at all.
- The poller only reads and emits events. It never merges or approves, and holds no new capability; ADR-008 is untouched.

## Consequences

- A deployment that can only reach outbound still learns about issues, pull requests, comments and reviews, with no inbound exposure and no extra component.
- Polling adds up to one interval of latency and spends API calls on quiet repositories (bounded by conditional requests). Webhooks stay the default wherever they can be delivered; the two can run together without double-processing because they share the delivery dedupe and stable ids.
- First version scope: it reads the first page (100) of each list per poll and follows the cursor, fetches reviews per changed pull request, and supports GitHub App auth only. Pagination beyond the first page and plain-token polling are left as follow-ups; a very busy repository catches up over successive polls as the cursor advances.
- Polling has no "reopened" event: a poll that sees a pull request open calls `workflow.onPullRequestReopened` directly instead of emitting one (#56). That call changes nothing unless Kiln parked a task for that pull request's close, so repeating it is harmless, but polled reopens get no delivery record and no automation trigger.
