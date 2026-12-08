# Spec #38: Poll GitHub when inbound webhooks can't be delivered

Some deployments sit on a network that allows only outbound connections, so GitHub never delivers webhooks and Kiln learns nothing about issues, pull requests, comments and reviews. Add a polling path, over the existing outbound GitHub App connection, that feeds the same internal pipeline the webhook uses. See [ADR-023](../adr/0023-github-polling.md).

## Acceptance criteria

- Behind a config flag (`KILN_GITHUB_POLL`, default off); webhook-driven installs are unaffected.
- Reads, per installation and repository, the issues, pull requests, issue and review comments and reviews changed since the last poll, and emits the SAME internal events as the webhook, through `routeGitHubMentions` then `automations.handle`.
- Each issue, pull request, comment and review is processed exactly once, including when a repository is re-polled and when a webhook and a poll overlap.
- Per-repository cursor (update times and ETags) persists in the Store; time comes from the injected `Clock`; polling is rate-limited by an interval and conditional requests.
- Reuses the existing GitHub interface, has a Fake, and `packages/*` does not import `apps/*`.

## Design

### `packages/integrations` — the external surface (with a Fake)

`GitHubActivityApi` reads a GitHub App's repositories and the resources changed since a timestamp, with conditional requests:

- `repositories()`, `issuesSince`, `issueCommentsSince`, `reviewCommentsSince` (REST `since`, ascending by update time), `pullsUpdated` (no `since`; newest-updated first), `reviewsFor(pull)`.
- Each list call returns `{ items, etag, notModified }`; `notModified` is GitHub's 304 to an `If-None-Match`.
- `HttpGitHubActivity` mints per-owner installation tokens from the same `HttpGitHubAppAuth` instances the forge uses (installation of the repo's owner, else the first app), and flattens repositories across apps.
- `FakeGitHubActivity` returns fixed lists filtered by `since`, for tests.

### `packages/engine` — `GitHubPoller`

Runs from `kiln.tick()` when `options.githubActivity` is set, at most once per `githubPollIntervalMs` (default 60 s, tracked in the store so it survives restarts). Per repository it:

1. Loads the cursor `{ issues, issueComments, reviewComments, pulls, reviews, etags }` (first poll looks back `githubPollLookbackMs`, default one hour).
2. Fetches each stream since its cursor and synthesizes webhook-shaped payloads that `normalizeGitHubEvents` already understands:
   - issues (non-PR, created since cursor) → `issue_created` / `issue_mentioned`;
   - issue comments (created since cursor, on issues or PRs) → `issue_commented` / `pull_request_commented` (+ mentioned);
   - review comments → `pull_request_commented` (+ mentioned);
   - pulls → `pull_request_opened` when created since cursor, `pull_request_merged` / `pull_request_closed` when closed since cursor;
   - reviews on changed PRs → `pull_request_review_submitted`.
3. Emits each as its own delivery with a deterministic id (`poll:gh:<kind>:<resource-id>`), through `routeGitHubMentions` then `automations.handle` (and the `kiln/factory-config` check, exactly as the webhook route does).
4. Advances the cursor to the newest update/submit time seen per stream.

Exactly once rests on two things: the per-stream cursor (an unchanged repository emits nothing) and the stable delivery id (`automations.handle`'s delivery dedupe drops a re-poll, and a webhook that also arrives for the same resource).

### `apps/api/src/config.ts`

When `KILN_GITHUB_POLL=1`, build `HttpGitHubActivity` from the same env/created GitHub App auth(s) and pass it, with `KILN_GITHUB_POLL_INTERVAL_MS` and `KILN_GITHUB_POLL_LOOKBACK_MS`, into `KilnOptions`.

## Tests

`packages/engine/src/github-poll.test.ts` (Fake-backed): each issue, PR, comment and review emitted exactly once and nothing on an unchanged re-poll; the deliveries go through `routeGitHubMentions` + `automations.handle` (and not a second time); an overlapping re-delivery is dropped by the delivery dedupe; and the poller only runs once an interval has elapsed on the injected clock.

## Out of scope (follow-ups)

Pagination beyond the first page per poll (the cursor catches a busy repository up over successive polls), and polling with a plain `GITHUB_TOKEN` rather than a GitHub App.
