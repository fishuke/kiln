import { FakeJiraActivity, normalizeJiraEvents, type IncomingEvent } from "@kiln/integrations";
import { describe, expect, it, vi } from "vitest";
import { JiraPoller } from "./jira-poll";
import { createTestKiln } from "./testing";
import { C, FakeClock } from "./types";

// The clock sits at 09:00 UTC; the first poll looks back one hour, so 08:30 activity is in range.
const T = "2026-10-20T08:30:00.000+0000";
const LATER = "2026-10-20T10:40:00.000+0200"; // 08:40 UTC, in Jira's offset form
const team = { id: "t-1", name: "Platform", title: "Platform", isShared: true };

const fields = (extra: Record<string, unknown> = {}) => ({ summary: "S", project: { key: "ENG" }, issuetype: { name: "Bug" }, labels: ["kiln-ready"], status: { id: "3" }, customfield_10001: team, creator: { accountId: "u1", displayName: "Alice" }, created: T, updated: LATER, ...extra });

function fixtureApi() {
  return new FakeJiraActivity({
    issues: [
      {
        id: "1001",
        key: "ENG-7",
        self: "https://acme.atlassian.net/rest/api/3/issue/1001",
        fields: fields({ comment: { total: 1 } }),
        changelog: {
          histories: [
            { id: "h1", created: LATER, author: { accountId: "u1" }, items: [{ field: "labels", fromString: "", toString: "kiln-ready" }, { field: "status", from: "1", to: "3", toString: "In Progress" }] },
            { id: "h0", created: "2026-10-20T07:00:00.000+0000", author: { accountId: "u1" }, items: [{ field: "labels", fromString: "", toString: "old" }] },
          ],
        },
      },
    ],
    comments: { "ENG-7": [{ id: "c1", created: LATER, author: { accountId: "u2" }, body: "a note" }, { id: "c0", created: "2026-10-20T07:00:00.000+0000", author: { accountId: "u2" }, body: "old" }] },
  });
}

const collect = (seen: IncomingEvent[]) => ({ onDelivery: (events: IncomingEvent[]) => void seen.push(...events) });

describe("Jira poller", () => {
  it("emits each new issue, change and comment once, with the webhook's event data, and nothing on an unchanged re-poll", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: IncomingEvent[] = [];
    const poller = new JiraPoller(kiln, () => fixtureApi(), collect(seen));

    expect(await poller.poll()).toEqual({ emitted: 3 });
    expect(seen.map((e) => e.event)).toEqual(["issue_created", "issue_labeled", "status_changed", "comment_created"]);
    expect(seen.map((e) => e.deliveryId)).toEqual(["poll:jira:issue_created:1001", "poll:jira:history:h1", "poll:jira:history:h1", "poll:jira:comment:c1"]);
    expect(seen[1]!.data).toMatchObject({ issueId: "ENG-7", project_keys: ["ENG"], issue_type: "Bug", team_names: ["Platform"], added_labels: ["kiln-ready"], url: "https://acme.atlassian.net/browse/ENG-7" });

    seen.length = 0;
    expect(await poller.poll()).toEqual({ emitted: 0 });
    expect(seen).toEqual([]);
  });

  it("starts an agent session when a change assigns the issue to the factory's Jira user", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: IncomingEvent[] = [];
    const api = new FakeJiraActivity({ issues: [{ id: "1", key: "ENG-1", fields: fields({ created: "2026-10-19T08:00:00.000+0000" }), changelog: { histories: [{ id: "h9", created: T, author: { accountId: "u1" }, items: [{ field: "assignee", to: "bot" }] }] } }] });
    await new JiraPoller(kiln, () => api, { ...collect(seen), botAccountId: () => "bot" }).poll();
    expect(seen.map((e) => e.event)).toEqual(["agent_session_created"]);
  });

  it("links to the issue on the Jira site when the API answers with gateway addresses", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: IncomingEvent[] = [];
    const api = new FakeJiraActivity({ issues: [{ id: "5", key: "ENG-5", self: "https://api.atlassian.com/ex/jira/c1/rest/api/3/issue/5", fields: fields({ comment: { total: 0 } }) }] });
    await new JiraPoller(kiln, () => api, { ...collect(seen), siteUrl: "https://acme.atlassian.net/" }).poll();
    expect(seen[0]!.data.url).toBe("https://acme.atlassian.net/browse/ENG-5");
  });

  it("sends the events down the webhook's path, automations.handle", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const handle = vi.spyOn(kiln.automations, "handle");
    const poller = new JiraPoller(kiln, () => fixtureApi());
    await poller.poll();
    expect(handle).toHaveBeenCalledTimes(3);
    handle.mockClear();
    await poller.poll();
    expect(handle).not.toHaveBeenCalled();
  });

  it("drops an event that arrives again with the poller's delivery id", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    await new JiraPoller(kiln, () => fixtureApi()).poll();
    const again = normalizeJiraEvents({ webhookEvent: "comment_created", issue: { key: "ENG-7", fields: fields() }, comment: { id: "c1", author: { accountId: "u2" }, body: "a note" } }, "poll:jira:comment:c1");
    expect((await kiln.automations.handle(again)).duplicate).toBe(true);
  });

  it("only polls once an interval has passed on the injected clock", async () => {
    const clock = new FakeClock();
    const { kiln } = createTestKiln({ clock });
    const api = fixtureApi();
    const poller = new JiraPoller(kiln, () => api, { intervalMs: 60_000 });
    await poller.tick();
    await poller.tick();
    expect(api.searches).toHaveLength(1);
    clock.advance(60_000);
    await poller.tick();
    expect(api.searches).toHaveLength(2);
    // The second search starts at the newest update the first one saw.
    expect(api.searches[1]!.since).toBe("2026-10-20T08:40:00.000Z");
  });

  it("looks back only as far as configured on the first poll", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: IncomingEvent[] = [];
    await new JiraPoller(kiln, () => fixtureApi(), { ...collect(seen), lookbackMs: 10 * 60_000 }).poll();
    expect(seen).toEqual([]);
  });

  it("does not ask for comments on an issue that has none", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const api = new FakeJiraActivity({ issues: [{ id: "2", key: "ENG-2", fields: fields({ comment: { total: 0 } }) }] });
    await new JiraPoller(kiln, () => api).poll();
    expect(api.commentCalls).toEqual([]);
  });

  it("stops at an issue that fails and reads it again on the next poll", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: IncomingEvent[] = [];
    const api = fixtureApi();
    const comments = vi.spyOn(api, "recentComments").mockRejectedValueOnce(new Error("Jira is down"));
    const poller = new JiraPoller(kiln, () => api, collect(seen));
    await poller.poll();
    expect(kiln.store.get<{ id: string; since?: string }>(C.jiraPollCursors, "jira")?.since).toBe("2026-10-20T08:00:00.000Z");
    await poller.poll();
    expect(comments).toHaveBeenCalledTimes(2);
    expect(seen.map((e) => e.event)).toContain("comment_created");
  });

  it("does nothing while Jira is not connected", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    expect(await new JiraPoller(kiln, () => undefined).poll()).toEqual({ emitted: 0 });
  });
});
