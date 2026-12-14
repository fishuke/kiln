import { jiraTime, normalizeJiraEvents, type IncomingEvent, type JiraActivityApi } from "@kiln/integrations";
import type { Kiln } from "./kiln";
import { C } from "./types";

type Payload = Record<string, any>;

const DEFAULT_INTERVAL_MS = 60_000;
/** How far the very first poll looks back (later polls follow the stored cursor). */
const DEFAULT_LOOKBACK_MS = 60 * 60_000;
const LAST_RUN = "_last_run";
const CURSOR = "jira";

/** The newest issue update time seen, so a poll reads only what changed after it. */
type Cursor = { id: string; since?: string };

/**
 * Learns about Jira activity by polling, for deployments that cannot receive inbound webhooks
 * (ADR-023 applied to Jira). It reads the issues that changed since the last poll and builds the
 * payloads Jira's webhook sends from each new issue, changelog entry and comment, so
 * `normalizeJiraEvents` and `automations.handle` treat them as they treat a webhook.
 *
 * Exactly once: the cursor skips what an earlier poll saw, and every delivery has an id made from
 * the resource's own id, so the delivery dedupe in `automations.handle` drops a repeat. Time comes
 * from the injected clock.
 */
export class JiraPoller {
  constructor(
    private readonly k: Kiln,
    private readonly api: () => JiraActivityApi | undefined,
    private readonly opts: { intervalMs?: number; lookbackMs?: number; botAccountId?: () => string | undefined; siteUrl?: string; onDelivery?: (events: IncomingEvent[]) => void } = {},
  ) {}

  /** Poll when at least one interval has passed since the last run (restart-safe via the store). */
  async tick(): Promise<void> {
    const now = this.k.clock.now();
    const last = this.k.store.get<{ id: string; at: string }>(C.jiraPollCursors, LAST_RUN)?.at;
    if (last && now.getTime() - Date.parse(last) < (this.opts.intervalMs ?? DEFAULT_INTERVAL_MS)) return;
    this.k.store.put(C.jiraPollCursors, { id: LAST_RUN, at: now.toISOString() });
    await this.poll();
  }

  /** One pass over the issues that changed. Returns how many deliveries were emitted. */
  async poll(): Promise<{ emitted: number }> {
    const api = this.api();
    if (!api) return { emitted: 0 };
    const now = this.k.clock.now();
    const cursor = this.k.store.get<Cursor>(C.jiraPollCursors, CURSOR);
    const since = cursor?.since ? Date.parse(cursor.since) : now.getTime() - (this.opts.lookbackMs ?? DEFAULT_LOOKBACK_MS);
    const issues = await api.issuesUpdatedSince(new Date(since), now);
    let emitted = 0;
    let high = since;
    for (const issue of issues) {
      const updated = jiraTime(issue.fields?.updated);
      if (updated <= since) continue;
      try {
        emitted += await this.pollIssue(api, issue, since);
      } catch (err) {
        // Keep the cursor before this issue, so the next poll reads it again.
        this.k.audit("kiln", "jira_poll.issue_failed", String(issue.key), { error: err instanceof Error ? err.message : String(err) });
        break;
      }
      high = Math.max(high, updated);
    }
    this.k.store.put(C.jiraPollCursors, { id: CURSOR, since: new Date(high).toISOString() });
    return { emitted };
  }

  private async pollIssue(api: JiraActivityApi, polled: Payload, since: number): Promise<number> {
    // Through the API gateway `self` is a gateway address; the issue's link is made from the site's.
    const site = this.opts.siteUrl?.replace(/\/$/, "");
    const issue = site ? { ...polled, self: `${site}/rest/api/3/issue/${polled.id}` } : polled;
    const f = (issue.fields ?? {}) as Payload;
    const after = (x: Payload) => jiraTime(x.created) > since;
    const oldestFirst = (a: Payload, b: Payload) => jiraTime(a.created) - jiraTime(b.created);
    let count = 0;
    if (after(f)) count += await this.emit({ webhookEvent: "jira:issue_created", issue, user: f.creator ?? f.reporter }, `poll:jira:issue_created:${issue.id}`);
    const histories = ((issue.changelog?.histories ?? []) as Payload[]).filter(after).sort(oldestFirst);
    for (const h of histories) count += await this.emit({ webhookEvent: "jira:issue_updated", issue, user: h.author, changelog: { id: h.id, items: h.items ?? [] } }, `poll:jira:history:${h.id}`);
    if (f.comment?.total === 0) return count;
    const comments = (await api.recentComments(String(issue.key))).filter(after).sort(oldestFirst);
    for (const comment of comments) count += await this.emit({ webhookEvent: "comment_created", issue, comment }, `poll:jira:comment:${comment.id}`);
    return count;
  }

  /** Normalize to internal events and hand them to automations, as the webhook route does. */
  private async emit(payload: Payload, deliveryId: string): Promise<number> {
    const events = normalizeJiraEvents(payload, deliveryId, { botAccountId: this.opts.botAccountId?.() });
    if (!events.length) return 0;
    this.opts.onDelivery?.(events);
    await this.k.automations.handle(events);
    return 1;
  }
}
