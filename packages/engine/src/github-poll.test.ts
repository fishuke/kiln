import { FakeHarness } from "@kiln/harness";
import { FakeForge, FakeGitHubActivity, normalizeGitHubEvents, type IncomingEvent } from "@kiln/integrations";
import { describe, expect, it, vi } from "vitest";
import { GitHubPoller } from "./github-poll";
import { createTestKiln } from "./testing";
import { FakeClock } from "./types";

// The clock sits at 09:00; the first poll looks back one hour, so 08:30 activity is in range.
const T = "2026-10-20T08:30:00Z";
const REVIEW_T = "2026-10-20T08:40:00Z";

function fixtureApi() {
  return new FakeGitHubActivity({
    repos: [{ owner: "acme", name: "web" }],
    issues: [{ number: 1, created_at: T, updated_at: T, title: "A bug", body: "", html_url: "https://github.com/acme/web/issues/1", user: { login: "alice" }, labels: [], assignees: [] }],
    issueComments: [
      { id: 101, created_at: T, updated_at: T, body: "@kiln-factory please take this", html_url: "https://github.com/acme/web/issues/1#issuecomment-101", issue_url: "https://api.github.com/repos/acme/web/issues/1", user: { login: "alice" } },
    ],
    reviewComments: [
      { id: 201, created_at: T, updated_at: T, body: "a small nit", path: "a.ts", html_url: "https://github.com/acme/web/pull/2#discussion_r201", pull_request_url: "https://api.github.com/repos/acme/web/pulls/2", user: { login: "bob" } },
    ],
    pulls: [{ number: 2, state: "open", created_at: T, updated_at: T, title: "Add thing", body: "", html_url: "https://github.com/acme/web/pull/2", user: { login: "bob" }, head: { ref: "feat", sha: "abc123" }, base: { ref: "main" }, draft: false, labels: [] }],
    reviews: { 2: [{ id: 301, submitted_at: REVIEW_T, state: "CHANGES_REQUESTED", body: "please fix", user: { login: "bob" } }] },
  });
}

describe("GitHub poller", () => {
  it("emits each issue, pull request, comment and review exactly once, and nothing on an unchanged re-poll", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: string[] = [];
    const poller = new GitHubPoller(kiln, fixtureApi(), { onDelivery: (events: IncomingEvent[]) => seen.push(...events.map((e) => e.event)) });

    await poller.poll();
    expect([...seen].sort()).toEqual(["issue_commented", "issue_created", "issue_mentioned", "pull_request_commented", "pull_request_opened", "pull_request_review_submitted"]);

    seen.length = 0;
    await poller.poll();
    expect(seen).toEqual([]); // the per-stream cursor suppresses the unchanged re-poll
  });

  it("puts a task parked for a closed pull request back when polling sees the pull request open again (#56)", async () => {
    const harness = new FakeHarness(async (ctx) => {
      await ctx.opts.sandbox.writeFile(`${ctx.opts.cwd ? `${ctx.opts.cwd}/` : ""}a.txt`, "x");
      return { summary: "Changed it." };
    });
    const { kiln } = createTestKiln({ clock: new FakeClock(), forge: new FakeForge(), preview: false, harness: () => harness });
    const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix it", body: "", source: { provider: "kiln" }, requester: "a@acme.test", session: true });
    await kiln.workflow.advance(wi.id);
    const pr = kiln.workflow.get(wi.id)!.pr!;
    await kiln.workflow.onPullRequestClosed(pr.repo, pr.number);
    expect(kiln.workflow.get(wi.id)!.state).toBe("blocked");
    const [owner, name] = pr.repo.split("/");
    const api = new FakeGitHubActivity({
      repos: [{ owner: owner!, name: name! }],
      pulls: [{ number: pr.number, state: "open", created_at: T, updated_at: T, title: "Fix it", body: "", html_url: pr.url, user: { login: "kiln" }, head: { ref: "feat", sha: "abc123" }, base: { ref: "main" }, draft: false, labels: [] }],
    });
    await new GitHubPoller(kiln, api).poll();
    const after = kiln.workflow.get(wi.id)!;
    expect(after.state).toBe("handed_off");
    expect(after.pr?.closedAt).toBeUndefined();
  });

  it("feeds the same downstream pipeline the webhook uses (routeGitHubMentions + automations.handle)", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const route = vi.spyOn(kiln.integrations, "routeGitHubMentions");
    const handle = vi.spyOn(kiln.automations, "handle");
    const poller = new GitHubPoller(kiln, fixtureApi());

    await poller.poll();
    expect(handle).toHaveBeenCalledTimes(5);
    expect(route).toHaveBeenCalledTimes(5);

    handle.mockClear();
    await poller.poll();
    expect(handle).not.toHaveBeenCalled();
  });

  it("drops a re-delivered event through the delivery dedupe when a webhook and a poll overlap", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const poller = new GitHubPoller(kiln, fixtureApi());
    await poller.poll();

    // The same comment arriving again (e.g. via a webhook) carries the poller's stable delivery id.
    const again = normalizeGitHubEvents(
      "issue_comment",
      { action: "created", repository: { full_name: "acme/web" }, issue: { number: 1 }, comment: { id: 101, body: "@kiln-factory please take this", user: { login: "alice" } }, sender: { login: "alice" } },
      "poll:gh:issue_comment:101",
    );
    const result = await kiln.automations.handle(again);
    expect(result.duplicate).toBe(true);
  });

  it("only polls once an interval has elapsed on the injected clock", async () => {
    const clock = new FakeClock();
    const { kiln } = createTestKiln({ clock });
    const api = fixtureApi();
    const spy = vi.spyOn(api, "repositories");
    const poller = new GitHubPoller(kiln, api, { intervalMs: 60_000 });

    await poller.tick();
    await poller.tick(); // too soon: skipped
    expect(spy).toHaveBeenCalledTimes(1);

    clock.advance(60_000);
    await poller.tick();
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("honours a configured first-poll look-back window", async () => {
    // The clock is at 09:00 and the fixture activity is at 08:30. A 10-minute look-back (floor 08:50)
    // puts it out of range, so nothing is emitted; the default one-hour window would have caught it.
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const seen: string[] = [];
    const poller = new GitHubPoller(kiln, fixtureApi(), { lookbackMs: 10 * 60_000, onDelivery: (events: IncomingEvent[]) => seen.push(...events.map((e) => e.event)) });

    await poller.poll();
    expect(seen).toEqual([]);
  });

  it("emits issue_labeled for each label added to an issue, including labels set at open, and never for pull requests (#91)", async () => {
    const { kiln } = createTestKiln({ clock: new FakeClock() });
    const issue = { number: 7, title: "Clean up", body: "", html_url: "https://github.com/acme/web/issues/7", user: { login: "alice" }, labels: [{ name: "factory:webapp" }], assignees: [] };
    const api = new FakeGitHubActivity({
      repos: [{ owner: "acme", name: "web" }],
      issueEvents: [
        { id: 900, event: "labeled", created_at: "2026-10-20T07:00:00Z", label: { name: "old" }, actor: { login: "alice" }, issue },
        { id: 901, event: "labeled", created_at: T, label: { name: "factory:webapp" }, actor: { login: "alice" }, issue },
        { id: 902, event: "assigned", created_at: T, actor: { login: "alice" }, issue },
        { id: 903, event: "labeled", created_at: T, label: { name: "factory:webapp" }, actor: { login: "bob" }, issue: { ...issue, number: 8, pull_request: {} } },
      ],
    });
    const seen: IncomingEvent[] = [];
    const poller = new GitHubPoller(kiln, api, { onDelivery: (events: IncomingEvent[]) => seen.push(...events) });

    await poller.poll();
    expect(seen.map((e) => [e.event, e.data.number, e.data.label, e.deliveryId])).toEqual([["issue_labeled", 7, "factory:webapp", "poll:gh:issue_labeled:901"]]);
    expect(seen[0]!.data.labels).toEqual(["factory:webapp"]);

    seen.length = 0;
    await poller.poll();
    expect(seen).toEqual([]);
  });

  it("polls a factory's repositories every interval and the others every 30 minutes (#95)", async () => {
    const clock = new FakeClock();
    const { kiln } = createTestKiln({ clock });
    const factoryRepo = kiln.defs.resolved(kiln.defs.get("webapp")!.appliedSha!).factory.repositories[0]!;
    const api = new FakeGitHubActivity({ repos: [{ owner: "other", name: "quiet" }, { owner: factoryRepo.owner, name: factoryRepo.name }] });
    const read = vi.spyOn(api, "pullsUpdated");
    const polled = () => (read.mock.calls.splice(0) as unknown as [{ name: string }][]).map(([r]) => r.name);
    const poller = new GitHubPoller(kiln, api, { intervalMs: 60_000 });

    await poller.tick();
    expect(polled()).toEqual([factoryRepo.name, "quiet"]); // the factory's first
    clock.advance(60_000);
    await poller.tick();
    expect(polled()).toEqual([factoryRepo.name]);
    clock.advance(29 * 60_000);
    await poller.tick();
    expect(polled()).toEqual([factoryRepo.name, "quiet"]);
  });

  it("misses nothing in a repository polled less often than the look-back (#95)", async () => {
    const clock = new FakeClock();
    const { kiln } = createTestKiln({ clock });
    const issues: Record<string, unknown>[] = [];
    const api = new FakeGitHubActivity({ repos: [{ owner: "other", name: "quiet" }], issues });
    const seen: string[] = [];
    const poller = new GitHubPoller(kiln, api, { lookbackMs: 10 * 60_000, onDelivery: (events: IncomingEvent[]) => seen.push(...events.map((e) => e.event)) });

    await poller.poll();
    clock.advance(5 * 60_000);
    const at = clock.now().toISOString();
    issues.push({ number: 5, created_at: at, updated_at: at, title: "Early", body: "", html_url: "https://github.com/other/quiet/issues/5", user: { login: "alice" }, labels: [], assignees: [] });
    clock.advance(25 * 60_000);
    await poller.poll();
    expect(seen).toEqual(["issue_created"]);
  });

  it("stops reading an owner's repositories while less than 20% of its rate limit is left, until the reset (#95)", async () => {
    const clock = new FakeClock();
    const { kiln } = createTestKiln({ clock });
    const api = new FakeGitHubActivity({ repos: [{ owner: "busy", name: "a" }, { owner: "busy", name: "b" }, { owner: "calm", name: "c" }] });
    const read = vi.spyOn(api, "pullsUpdated");
    const polled = () => (read.mock.calls.splice(0) as unknown as [{ name: string }][]).map(([r]) => r.name);
    const poller = new GitHubPoller(kiln, api);

    api.limits.busy = { limit: 5000, remaining: 999, resetAt: clock.now().getTime() + 10 * 60_000 };
    await poller.poll();
    expect(polled()).toEqual(["c"]);
    expect(kiln.auditLog().filter((a) => a.action === "github_poll.paused")).toHaveLength(1);

    clock.advance(60_000);
    await poller.poll();
    expect(kiln.auditLog().filter((a) => a.action === "github_poll.paused")).toHaveLength(1); // once per pause

    clock.advance(9 * 60_000);
    await poller.poll();
    expect(polled()).toEqual(["a", "b"]);
  });
});
