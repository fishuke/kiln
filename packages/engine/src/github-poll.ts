import { GITHUB_BOT_HANDLE, normalizeGitHubEvents, type GitHubActivityApi, type IncomingEvent } from "@kiln/integrations";
import type { Kiln } from "./kiln";
import { C } from "./types";

type Payload = Record<string, any>;

const DEFAULT_INTERVAL_MS = 60_000;
/** How far the very first poll of a repository looks back (later polls follow the stored cursor). */
const DEFAULT_LOOKBACK_MS = 60 * 60_000;
/** How often a repository that no active factory works on is read. */
const OTHER_REPOS_INTERVAL_MS = 30 * 60_000;
/** The share of an owner's rate limit polling leaves for the rest of Kiln, such as opening pull requests. */
const RATE_LIMIT_RESERVE = 0.2;
/** Re-read this much before the last poll, for activity GitHub lists late. */
const OVERLAP_MS = 60_000;
const LAST_RUN = "_last_run";

/**
 * Per-repository cursor: the newest update time seen on each stream (so re-polling an unchanged
 * repository emits nothing) and the ETag of each list (so GitHub can answer 304 when nothing changed).
 * GHE.com signs the avatar URLs in a list with a token that changes, so there most non-empty lists cost a request.
 */
type Cursor = {
  id: string;
  /** When the last poll was tried, and when the last complete one started. */
  triedAt?: string;
  polledAt?: string;
  issues?: string;
  issueComments?: string;
  reviewComments?: string;
  pulls?: string;
  reviews?: string;
  issueEvents?: string;
  etags?: { issues?: string; issueComments?: string; reviewComments?: string; pulls?: string; issueEvents?: string };
};

/** The newest update time among a page of resources, falling back to the previous cursor. */
function high(prev: string | undefined, items: Payload[], field = "updated_at"): string | undefined {
  return items.reduce((max, x) => {
    const t = String(x[field] ?? "");
    return t > (max ?? "") ? t : max;
  }, prev);
}

/**
 * Learns about GitHub activity by polling, for deployments that cannot receive inbound webhooks
 * (ADR-023). It reads each installation's repositories and the issues, pull requests, comments and
 * reviews that changed since the last poll, then emits the SAME internal events the webhook route
 * does — through `routeGitHubMentions` and `automations.handle` — so there is one downstream path.
 *
 * Exactly once: each synthesized delivery carries a deterministic id (the resource's own id), so a
 * re-poll is dropped by the delivery dedupe in `automations.handle`; and the per-stream cursor keeps
 * an unchanged repository from re-emitting at all. Time comes from the injected clock, never `Date.now()`.
 */
export class GitHubPoller {
  /** Owners whose pause is already in the audit log. */
  private readonly paused = new Set<string>();

  constructor(
    private readonly k: Kiln,
    private readonly api: GitHubActivityApi,
    private readonly opts: { intervalMs?: number; lookbackMs?: number; onDelivery?: (events: IncomingEvent[]) => void } = {},
  ) {}

  /** Poll when at least one interval has passed since the last run (restart-safe via the store). */
  async tick(): Promise<void> {
    const now = this.k.clock.now();
    const interval = this.opts.intervalMs ?? DEFAULT_INTERVAL_MS;
    const last = this.k.store.get<{ id: string; at: string }>(C.githubPollCursors, LAST_RUN)?.at;
    if (last && now.getTime() - Date.parse(last) < interval) return;
    this.k.store.put(C.githubPollCursors, { id: LAST_RUN, at: now.toISOString() });
    await this.poll();
  }

  /** One pass over every reachable repository that is due, factories' first. Returns how many deliveries were emitted. */
  async poll(): Promise<{ emitted: number }> {
    let emitted = 0;
    const repos = await this.api.repositories().catch((err) => {
      this.k.audit("kiln", "github_poll.repositories_failed", "github", { error: String(err) });
      return [] as { owner: string; name: string }[];
    });
    const followed = this.followedRepos();
    const isFollowed = (r: { owner: string; name: string }) => followed.has(`${r.owner}/${r.name}`.toLowerCase());
    const due = repos.filter((r) => !isFollowed(r) && this.otherRepoDue(r));
    for (const repo of [...repos.filter(isFollowed), ...due]) {
      if (this.limitLow(repo.owner)) continue;
      try {
        emitted += await this.pollRepo(repo);
      } catch (err) {
        this.k.audit("kiln", "github_poll.repo_failed", `${repo.owner}/${repo.name}`, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { emitted };
  }

  /** The repositories active factories work on or keep their definition in (lower-case `owner/name`). */
  private followedRepos(): Set<string> {
    const keys = new Set<string>();
    for (const f of this.k.defs.list()) {
      if (f.status !== "active") continue;
      const repos = f.appliedSha ? this.k.defs.resolved(f.appliedSha).factory.repositories : [];
      for (const r of [...repos, ...(f.definitionRepo ? [f.definitionRepo] : [])]) keys.add(`${r.owner}/${r.name}`.toLowerCase());
    }
    return keys;
  }

  private otherRepoDue(repo: { owner: string; name: string }): boolean {
    const last = this.k.store.get<Cursor>(C.githubPollCursors, `${repo.owner}/${repo.name}`)?.triedAt;
    return !last || this.k.clock.now().getTime() - Date.parse(last) >= OTHER_REPOS_INTERVAL_MS;
  }

  /** Whether an owner's rate limit is down to the reserve and has not reset yet. */
  private limitLow(owner: string): boolean {
    const rate = this.api.rateLimit(owner);
    if (!rate || rate.resetAt <= this.k.clock.now().getTime() || rate.remaining >= rate.limit * RATE_LIMIT_RESERVE) {
      this.paused.delete(owner);
      return false;
    }
    if (!this.paused.has(owner)) this.k.audit("kiln", "github_poll.paused", owner, { remaining: rate.remaining, limit: rate.limit, until: new Date(rate.resetAt).toISOString() });
    this.paused.add(owner);
    return true;
  }

  private selfLogins(): string[] {
    const slugs = this.k.githubApp.list().map((a) => a.slug);
    return [GITHUB_BOT_HANDLE, `${GITHUB_BOT_HANDLE}[bot]`, "kiln-factory[bot]", ...slugs.flatMap((s) => [s, `${s}[bot]`])];
  }

  private async pollRepo(repo: { owner: string; name: string }): Promise<number> {
    const key = `${repo.owner}/${repo.name}`;
    const now = this.k.clock.now();
    const cursor: Cursor = { ...(this.k.store.get<Cursor>(C.githubPollCursors, key) ?? { id: key }), triedAt: now.toISOString() };
    this.k.store.put(C.githubPollCursors, cursor);
    // A stream with no activity yet has no cursor of its own: look back to the last complete poll when that is longer ago.
    const lookback = now.getTime() - (this.opts.lookbackMs ?? DEFAULT_LOOKBACK_MS);
    const floor = new Date(cursor.polledAt ? Math.min(lookback, Date.parse(cursor.polledAt) - OVERLAP_MS) : lookback).toISOString();
    const next: Cursor = { ...cursor, polledAt: now.toISOString(), etags: { ...cursor.etags } };
    let count = 0;

    // Issues (the endpoint also returns pull requests, which the pulls stream handles).
    const issues = await this.api.issuesSince(repo, cursor.issues ?? floor, cursor.etags?.issues);
    if (!issues.notModified) {
      for (const issue of issues.items) {
        if (issue.pull_request) continue;
        if (String(issue.created_at ?? "") <= (cursor.issues ?? floor)) continue;
        count += await this.emit("issues", { action: "opened", repository: { full_name: key }, issue, sender: issue.user }, `poll:gh:issue:${issue.number}`);
      }
      next.issues = high(cursor.issues, issues.items);
      next.etags!.issues = issues.etag ?? cursor.etags?.issues;
    }

    // Labels added to issues, including those set when the issue was opened (#91). The events list
    // also carries pull requests' labels, which are not issue events.
    const events = await this.api.issueEvents(repo, cursor.etags?.issueEvents);
    if (!events.notModified) {
      for (const event of [...events.items].reverse()) {
        if (event.event !== "labeled" || !event.issue || event.issue.pull_request) continue;
        if (String(event.created_at ?? "") <= (cursor.issueEvents ?? floor)) continue;
        count += await this.emit("issues", { action: "labeled", repository: { full_name: key }, issue: event.issue, label: event.label, sender: event.actor }, `poll:gh:issue_labeled:${event.id}`);
      }
      next.issueEvents = high(cursor.issueEvents, events.items, "created_at");
      next.etags!.issueEvents = events.etag ?? cursor.etags?.issueEvents;
    }

    // Issue comments (on issues and pull requests).
    const comments = await this.api.issueCommentsSince(repo, cursor.issueComments ?? floor, cursor.etags?.issueComments);
    if (!comments.notModified) {
      for (const comment of comments.items) {
        if (String(comment.created_at ?? "") <= (cursor.issueComments ?? floor)) continue;
        const onPr = /\/pull\//.test(String(comment.html_url ?? ""));
        const number = Number(String(comment.issue_url ?? "").split("/").pop());
        const issue: Payload = { number, ...(onPr ? { pull_request: {} } : {}) };
        count += await this.emit("issue_comment", { action: "created", repository: { full_name: key }, issue, comment, sender: comment.user }, `poll:gh:issue_comment:${comment.id}`);
      }
      next.issueComments = high(cursor.issueComments, comments.items);
      next.etags!.issueComments = comments.etag ?? cursor.etags?.issueComments;
    }

    // Pull request review (diff) comments.
    const reviewComments = await this.api.reviewCommentsSince(repo, cursor.reviewComments ?? floor, cursor.etags?.reviewComments);
    if (!reviewComments.notModified) {
      for (const comment of reviewComments.items) {
        if (String(comment.created_at ?? "") <= (cursor.reviewComments ?? floor)) continue;
        const number = Number(String(comment.pull_request_url ?? "").split("/").pop());
        count += await this.emit(
          "pull_request_review_comment",
          { action: "created", repository: { full_name: key }, pull_request: { number }, comment, sender: comment.user },
          `poll:gh:review_comment:${comment.id}`,
        );
      }
      next.reviewComments = high(cursor.reviewComments, reviewComments.items);
      next.etags!.reviewComments = reviewComments.etag ?? cursor.etags?.reviewComments;
    }

    // Pull requests: opened, merged, closed, plus reviews on those that changed.
    const pulls = await this.api.pullsUpdated(repo, cursor.etags?.pulls);
    if (!pulls.notModified) {
      const reviewsSince = cursor.reviews ?? floor;
      for (const pr of pulls.items) {
        if (String(pr.updated_at ?? "") <= (cursor.pulls ?? floor)) continue;
        if (String(pr.created_at ?? "") > (cursor.pulls ?? floor)) {
          count += await this.emit("pull_request", { action: "opened", repository: { full_name: key }, pull_request: pr, sender: pr.user }, `poll:gh:pr_opened:${pr.number}`);
        }
        if (pr.state === "closed" && String(pr.closed_at ?? pr.merged_at ?? "") > (cursor.pulls ?? floor)) {
          // The close time keeps a close after a reopen from counting as a redelivery.
          count += await this.emit("pull_request", { action: "closed", repository: { full_name: key }, pull_request: pr, sender: pr.merged_by ?? pr.user }, pr.merged_at ? `poll:gh:pr_merged:${pr.number}` : `poll:gh:pr_closed:${pr.number}:${String(pr.closed_at ?? "")}`);
        }
        // Polling cannot tell a reopen from any other update, so it is not sent as an event; a task that Kiln parked for
        // this pull request's close goes back to waiting for its merge.
        if (pr.state === "open") await this.k.workflow.onPullRequestReopened(key, Number(pr.number));
        // Reviews have no "since" list endpoint, so fetch them per changed pull request.
        for (const review of await this.api.reviewsFor(repo, pr.number)) {
          next.reviews = high(next.reviews, [review], "submitted_at");
          if (String(review.submitted_at ?? "") <= reviewsSince) continue;
          count += await this.emit("pull_request_review", { action: "submitted", repository: { full_name: key }, review, pull_request: { number: pr.number }, sender: review.user }, `poll:gh:review:${review.id}`);
        }
      }
      next.pulls = high(cursor.pulls, pulls.items);
      next.etags!.pulls = pulls.etag ?? cursor.etags?.pulls;
    }

    this.k.store.put(C.githubPollCursors, next);
    return count;
  }

  /** Normalize to internal events and send them down the webhook's own path (route then handle). */
  private async emit(eventName: string, payload: Payload, deliveryId: string): Promise<number> {
    const events = normalizeGitHubEvents(eventName, payload, deliveryId, { selfLogins: this.selfLogins() });
    if (!events.length) return 0;
    this.opts.onDelivery?.(events);
    // Definition PRs get the kiln/factory-config check, exactly as the webhook route does.
    void this.k.integrations.checkDefinitionPullRequest(events[0]!).catch((err) => this.k.audit("kiln", "factory_config_check.failed", String(events[0]!.data.repo), { error: String(err) }));
    const routed = await this.k.integrations.routeGitHubMentions(events);
    await this.k.automations.handle(routed);
    return 1;
  }
}
