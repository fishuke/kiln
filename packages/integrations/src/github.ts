import { createSign } from "node:crypto";
import { mentionsIn, uniq, type IncomingEvent } from "./events";
import { githubHosts } from "./forge";
import { jsonRequest, ProviderHttpError } from "./http";

/** The handle people mention on GitHub, and the prefix of the routing label (`factory:<alias>`). */
export const GITHUB_BOT_HANDLE = "kiln-factory";
export const FACTORY_LABEL_PREFIX = "factory:";
export const factoryLabel = (alias: string) => `${FACTORY_LABEL_PREFIX}${alias}`;

type Fetch = typeof fetch;
type Payload = Record<string, any>;

export type GitHubNormalizeOptions = {
  /** Logins that are Kiln itself (e.g. kiln-factory[bot]); their events count as `self` for skip_bots. */
  selfLogins?: string[];
};

const loginOf = (u: { login?: string } | undefined | null) => u?.login;

/** Every automation event one GitHub delivery produces (a comment can be both commented and mentioned). */
export function normalizeGitHubEvents(eventName: string, payload: Payload, deliveryId?: string, options: GitHubNormalizeOptions = {}): IncomingEvent[] {
  const self = new Set((options.selfLogins ?? [`${GITHUB_BOT_HANDLE}[bot]`, GITHUB_BOT_HANDLE]).map((s) => s.toLowerCase()));
  const repo = payload.repository?.full_name as string | undefined;
  const sender = payload.sender as { login?: string; type?: string } | undefined;
  const author = sender?.login;
  const isSelf = Boolean(author && self.has(author.toLowerCase()));
  const isBot = sender?.type === "Bot" || Boolean(author?.endsWith("[bot]")) || isSelf;
  const issue = payload.issue ?? payload.pull_request;
  const base = {
    repo,
    repos: repo ? [repo] : [],
    number: issue?.number as number | undefined,
    labels: ((issue?.labels ?? []) as { name: string }[]).map((l) => l.name),
    assignees: ((issue?.assignees ?? []) as { login: string }[]).map((a) => a.login),
    title: issue?.title as string | undefined,
    body: (issue?.body ?? "") as string,
    url: issue?.html_url as string | undefined,
    author,
    authorIsBot: isBot,
    authorIsSelf: isSelf,
  };
  const ev = (event: string, extra: Record<string, unknown> = {}): IncomingEvent => ({ provider: "github", event, deliveryId, data: { ...base, ...extra } });
  const pr = payload.pull_request as Payload | undefined;
  const prExtra = pr ? { base: pr.base?.ref, head: pr.head?.ref, branch: pr.head?.ref, sha: pr.head?.sha, draft: Boolean(pr.draft) } : {};
  const out: IncomingEvent[] = [];
  switch (eventName) {
    case "issues": {
      const mentioned = mentionsIn(issue?.body);
      if (payload.action === "opened") {
        out.push(ev("issue_created", { mentioned }));
        if (mentioned.length) out.push(ev("issue_mentioned", { mentioned, text: issue?.body }));
      }
      if (payload.action === "labeled") out.push(ev("issue_labeled", { label: payload.label?.name }));
      if (payload.action === "assigned") out.push(ev("issue_assigned", { assignee: loginOf(payload.assignee), assignees: uniq([...base.assignees, loginOf(payload.assignee)]) }));
      break;
    }
    case "issue_comment": {
      // Edits and deletions never start work.
      if (payload.action !== "created") break;
      const onPr = Boolean(payload.issue?.pull_request);
      const text = payload.comment?.body as string | undefined;
      const mentioned = mentionsIn(text);
      const extra = { text, mentioned, commentId: payload.comment?.id, commentUrl: payload.comment?.html_url, author: loginOf(payload.comment?.user) ?? author };
      out.push(ev(onPr ? "pull_request_commented" : "issue_commented", extra));
      if (mentioned.length) out.push(ev(onPr ? "pull_request_mentioned" : "issue_mentioned", extra));
      break;
    }
    case "pull_request_review_comment": {
      if (payload.action !== "created") break;
      const text = payload.comment?.body as string | undefined;
      const mentioned = mentionsIn(text);
      const extra = { ...prExtra, text, mentioned, commentUrl: payload.comment?.html_url, path: payload.comment?.path };
      out.push(ev("pull_request_commented", extra));
      if (mentioned.length) out.push(ev("pull_request_mentioned", extra));
      break;
    }
    case "pull_request": {
      const a = payload.action as string;
      const map: Record<string, string> = {
        opened: "pull_request_opened",
        ready_for_review: "pull_request_ready",
        reopened: "pull_request_reopened",
        labeled: "pull_request_labeled",
        assigned: "pull_request_assigned",
        synchronize: "pull_request_synchronized",
        enqueued: "pull_request_enqueued",
        dequeued: "pull_request_dequeued",
        review_requested: "pull_request_review_requested",
      };
      if (a === "closed") {
        out.push(ev(pr?.merged ? "pull_request_merged" : "pull_request_closed", { ...prExtra, merged: Boolean(pr?.merged), mergedBy: loginOf(pr?.merged_by) }));
        break;
      }
      const name = map[a];
      if (!name) break;
      const extra: Record<string, unknown> = { ...prExtra, label: payload.label?.name };
      if (a === "assigned") extra.assignees = uniq([...base.assignees, loginOf(payload.assignee)]);
      if (a === "review_requested") {
        extra.reviewers = uniq([loginOf(payload.requested_reviewer), ...((pr?.requested_reviewers ?? []) as { login: string }[]).map((r) => r.login)]);
        extra.reviewer_teams = uniq([payload.requested_team?.slug, ...((pr?.requested_teams ?? []) as { slug: string }[]).map((t) => t.slug)]);
      }
      out.push(ev(name, extra));
      if (a === "opened") {
        const mentioned = mentionsIn(pr?.body);
        if (mentioned.length) out.push(ev("pull_request_mentioned", { ...prExtra, mentioned, text: pr?.body }));
      }
      break;
    }
    case "pull_request_review": {
      if (payload.action !== "submitted") break;
      const text = payload.review?.body as string | undefined;
      out.push(ev("pull_request_review_submitted", { ...prExtra, review_id: reviewIdOf(payload.review?.id), state: payload.review?.state, review_state: String(payload.review?.state ?? "").toLowerCase(), text, mentioned: mentionsIn(text) }));
      break;
    }
    case "check_suite": {
      const cs = payload.check_suite ?? {};
      const prs = ((cs.pull_requests ?? []) as { number: number }[]).map((p) => p.number);
      const extra = { conclusion: cs.conclusion, branch: cs.head_branch, head: cs.head_branch, sha: cs.head_sha, number: prs[0], pr_numbers: prs };
      if (payload.action === "completed") out.push(ev("check_suite_completed", extra));
      if (payload.action === "rerequested") out.push(ev("check_suite_rerequested", extra));
      break;
    }
    case "check_run": {
      if (payload.action === "rerequested") out.push(ev("check_run_rerequested", { name: payload.check_run?.name, sha: payload.check_run?.head_sha, checkRunId: payload.check_run?.id }));
      break;
    }
    case "status": {
      out.push(ev("commit_status", { context: payload.context, state: payload.state, sha: payload.sha, branch: ((payload.branches ?? []) as { name: string }[]).map((b) => b.name), url: payload.target_url }));
      break;
    }
    case "workflow_run": {
      if (payload.action !== "completed") break;
      const wr = payload.workflow_run ?? {};
      const prs = ((wr.pull_requests ?? []) as { number: number }[]).map((p) => p.number);
      out.push(
        ev("workflow_run_completed", {
          workflow: wr.name ?? payload.workflow?.name,
          conclusion: wr.conclusion,
          branch: wr.head_branch,
          head: wr.head_branch,
          sha: wr.head_sha,
          url: wr.html_url,
          title: `${wr.name ?? "workflow"} ${wr.conclusion ?? "completed"} on ${wr.head_branch ?? "?"}`,
          author: loginOf(wr.actor) ?? author,
          number: prs[0],
          pr_numbers: prs,
        }),
      );
      break;
    }
    case "push": {
      const commits = (payload.commits ?? []) as { added?: string[]; modified?: string[]; removed?: string[] }[];
      const paths = uniq(commits.flatMap((c) => [...(c.added ?? []), ...(c.modified ?? []), ...(c.removed ?? [])]));
      const branch = String(payload.ref ?? "").replace("refs/heads/", "");
      out.push({ provider: "github", event: "push", deliveryId, data: { repo, repos: repo ? [repo] : [], ref: payload.ref, head: branch, branch, sha: payload.after, paths, author: author ?? payload.pusher?.name, authorIsBot: isBot, authorIsSelf: isSelf, title: `push to ${branch}` } });
      break;
    }
  }
  return out;
}

/** The first event of a delivery (kept for callers that handle one event). */
export function normalizeGitHub(eventName: string, payload: Payload, deliveryId?: string, options?: GitHubNormalizeOptions): IncomingEvent | undefined {
  return normalizeGitHubEvents(eventName, payload, deliveryId, options)[0];
}

// ---------------------------------------------------------------------------------------------
// GitHub App: JWT and installation tokens

function base64url(input: Buffer | string) {
  return Buffer.from(input).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

/** An RS256 JWT for the GitHub App, valid ten minutes (backdated 60 s for clock skew). */
export function githubAppJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 60;
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const body = base64url(JSON.stringify({ iat, exp: iat + 600, iss: appId }));
  const sign = createSign("RSA-SHA256");
  sign.update(`${header}.${body}`);
  return `${header}.${body}.${base64url(sign.sign(privateKeyPem))}`;
}

/** Issues short-lived tokens for an installation. */
export interface GitHubAppAuth {
  installationToken(installationId?: string): Promise<string>;
  /** The installation that covers an owner (org or user). */
  installationFor(owner: string): Promise<string | undefined>;
}

export class FakeGitHubAppAuth implements GitHubAppAuth {
  readonly issued: string[] = [];
  constructor(private readonly installations: Record<string, string> = { acme: "1" }) {}
  async installationToken(installationId = "1") {
    const token = `ghs_fake_${installationId}_${this.issued.length + 1}`;
    this.issued.push(token);
    return token;
  }
  async installationFor(owner: string) {
    return this.installations[owner];
  }
}

export class HttpGitHubAppAuth implements GitHubAppAuth {
  private readonly cache = new Map<string, { token: string; expiresAt: number }>();
  /** Installation per account or organization; misses are retried after five minutes. */
  private readonly owners = new Map<string, { id?: string; at: number }>();
  /** Installations that refused the Dependabot alerts permission on a read token. */
  private readonly withoutAlerts = new Set<string>();

  constructor(private readonly options: { appId: string; privateKey: string; installationId?: string; baseUrl?: string; fetch?: Fetch; now?: () => number }) {}

  private now() {
    return this.options.now?.() ?? Date.now();
  }

  private async app<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await (this.options.fetch ?? fetch)(`${this.options.baseUrl ?? "https://api.github.com"}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${githubAppJwt(this.options.appId, this.options.privateKey, this.now())}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new ProviderHttpError("GitHub", res.status, `GitHub App ${method} ${path} returned ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  async installationFor(owner: string) {
    const list = await this.app<{ id: number; account: { login: string } }[]>("GET", "/app/installations?per_page=100");
    for (const i of list) this.owners.set(i.account.login.toLowerCase(), { id: i.id.toString(), at: this.now() });
    return list.find((i) => i.account.login.toLowerCase() === owner.toLowerCase())?.id.toString();
  }

  /** Every repository this app's installations can reach (every account or organization it is installed on). */
  async repositories(): Promise<{ owner: string; name: string }[]> {
    const installations = await this.app<{ id: number }[]>("GET", "/app/installations?per_page=100");
    const out: { owner: string; name: string }[] = [];
    for (const i of installations) {
      const token = await this.installationToken(i.id.toString());
      for (let page = 1; ; page++) {
        const r = await this.asInstallation<{ repositories: { name: string; owner: { login: string } }[] }>(token, `/installation/repositories?per_page=100&page=${page}`);
        out.push(...r.repositories.map((x) => ({ owner: x.owner.login, name: x.name })));
        if (r.repositories.length < 100) break;
      }
    }
    return out;
  }

  private async asInstallation<T>(token: string, path: string): Promise<T> {
    const res = await (this.options.fetch ?? fetch)(`${this.options.baseUrl ?? "https://api.github.com"}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
    });
    if (!res.ok) throw new Error(`GitHub GET ${path} returned ${res.status}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** This app's installation on an account or organization, if it has one (cached). */
  async installedOn(owner: string): Promise<string | undefined> {
    const key = owner.toLowerCase();
    const hit = this.owners.get(key);
    if (hit && (hit.id || this.now() - hit.at < 5 * 60_000)) return hit.id;
    const id = await this.installationFor(owner);
    this.owners.set(key, { id, at: this.now() });
    return id;
  }

  /** The installation on an account or organization, else the configured one. */
  async installationForOwner(owner: string) {
    return (await this.installedOn(owner)) ?? this.options.installationId;
  }

  async tokenForOwner(owner: string) {
    return this.installationToken(await this.installationForOwner(owner));
  }

  /** A token for one repository with contents write and metadata read only: what a sandbox needs to clone and push. */
  async repoToken(owner: string, repo: string) {
    return this.installationToken(await this.installationForOwner(owner), { repositories: [repo], permissions: { contents: "write", metadata: "read" } });
  }

  /**
   * Read-only, for an agent's CLI tools (gh): never a write permission. Asks to read Dependabot alerts too, so a CVE
   * factory's agents can list them; an installation that has not accepted that permission answers 422, and from then
   * on gets the token without it.
   */
  async readToken(owner: string, repos: string[]) {
    const installationId = await this.installationForOwner(owner);
    const base = { contents: "read", issues: "read", pull_requests: "read", checks: "read", actions: "read", metadata: "read" };
    if (installationId && !this.withoutAlerts.has(installationId)) {
      try {
        return await this.installationToken(installationId, { repositories: repos, permissions: { ...base, vulnerability_alerts: "read" } });
      } catch (e) {
        if (!(e instanceof ProviderHttpError) || e.status !== 422) throw e;
        this.withoutAlerts.add(installationId);
      }
    }
    return this.installationToken(installationId, { repositories: repos, permissions: base });
  }

  async installationToken(installationId = this.options.installationId, scope?: { repositories: string[]; permissions: Record<string, string> }) {
    if (!installationId) throw new Error("no GitHub App installation id: set GITHUB_APP_INSTALLATION_ID or connect GitHub");
    const key = scope ? `${installationId}:${scope.repositories.join(",")}:${Object.entries(scope.permissions).map(([k, v]) => `${k}=${v}`).join(",")}` : installationId;
    const hit = this.cache.get(key);
    if (hit && hit.expiresAt - this.now() > 5 * 60_000) return hit.token;
    const r = await this.app<{ token: string; expires_at: string }>("POST", `/app/installations/${installationId}/access_tokens`, scope);
    this.cache.set(key, { token: r.token, expiresAt: Date.parse(r.expires_at) });
    return r.token;
  }
}

// ---------------------------------------------------------------------------------------------
// GitHub activity polling: read issues, pull requests, comments and reviews that changed since a
// cursor. On a deployment that can only reach out (no inbound webhooks), the poller (in the engine)
// drives this to feed the same internal pipeline the GitHub webhook does.

/** A conditional-GET result: the parsed list, the new ETag, and whether GitHub answered 304. */
export type GitHubActivityPage = { items: Payload[]; etag?: string; notModified?: boolean };

/** What an owner's rate limit said last: its size, what is left, and when it resets (epoch ms). */
export type GitHubRateLimit = { limit: number; remaining: number; resetAt: number };

/**
 * Reads a GitHub App's repositories and the issues, pull requests, comments, reviews and issue
 * events that changed since a timestamp. One external system, one interface, one Fake (see `FakeGitHubActivity`).
 * All list calls support conditional requests (ETag / `If-None-Match`) so an unchanged poll is cheap.
 */
export interface GitHubActivityApi {
  /** Every repository the app(s) can reach, across their installations. */
  repositories(): Promise<{ owner: string; name: string }[]>;
  /** Issues and pull requests updated at or after `since` (ascending by update time). */
  issuesSince(repo: { owner: string; name: string }, since: string, etag?: string): Promise<GitHubActivityPage>;
  /** Issue comments (on issues and pull requests) updated at or after `since`. */
  issueCommentsSince(repo: { owner: string; name: string }, since: string, etag?: string): Promise<GitHubActivityPage>;
  /** Pull request review (diff) comments updated at or after `since`. */
  reviewCommentsSince(repo: { owner: string; name: string }, since: string, etag?: string): Promise<GitHubActivityPage>;
  /** Pull requests, most-recently-updated first (the REST endpoint takes no `since`). */
  pullsUpdated(repo: { owner: string; name: string }, etag?: string): Promise<GitHubActivityPage>;
  /** Reviews submitted on one pull request. */
  reviewsFor(repo: { owner: string; name: string }, pull: number): Promise<Payload[]>;
  /** The repository's issue events (labeled, assigned, …), newest first (the REST endpoint takes no `since`). */
  issueEvents(repo: { owner: string; name: string }, etag?: string): Promise<GitHubActivityPage>;
  /** The rate limit of an owner's installation as of the last answer; undefined before the first one. */
  rateLimit(owner: string): GitHubRateLimit | undefined;
}

/** Talks to GitHub REST with per-owner installation tokens from the connected GitHub App(s). */
export class HttpGitHubActivity implements GitHubActivityApi {
  private readonly limits = new Map<string, GitHubRateLimit>();

  constructor(private readonly options: { apps: () => HttpGitHubAppAuth[]; baseUrl?: string; fetch?: Fetch; now?: () => number }) {}

  rateLimit(owner: string) {
    return this.limits.get(owner.toLowerCase());
  }

  /** Every answer carries the limit; a secondary limit only says how long to wait (Retry-After). */
  private noteLimit(owner: string, res: Response) {
    const header = (name: string) => Number(res.headers.get(name) ?? NaN);
    const wait = header("retry-after");
    const [limit, remaining, reset] = [header("x-ratelimit-limit"), header("x-ratelimit-remaining"), header("x-ratelimit-reset")];
    if ((res.status === 403 || res.status === 429) && wait > 0) this.limits.set(owner.toLowerCase(), { limit: limit || 1, remaining: 0, resetAt: (this.options.now?.() ?? Date.now()) + wait * 1000 });
    else if (limit > 0 && remaining >= 0 && reset > 0) this.limits.set(owner.toLowerCase(), { limit, remaining, resetAt: reset * 1000 });
  }

  private async forOwner(owner: string): Promise<HttpGitHubAppAuth | undefined> {
    const apps = this.options.apps();
    for (const a of apps) if (await a.installedOn(owner)) return a;
    return apps[0];
  }

  async repositories(): Promise<{ owner: string; name: string }[]> {
    const all = await Promise.all(this.options.apps().map((a) => a.repositories()));
    const seen = new Set<string>();
    return all.flat().filter((r) => {
      const key = `${r.owner}/${r.name}`.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  private async get(repo: { owner: string; name: string }, path: string, etag?: string): Promise<GitHubActivityPage> {
    const app = await this.forOwner(repo.owner);
    if (!app) return { items: [] };
    const token = await app.tokenForOwner(repo.owner);
    const res = await (this.options.fetch ?? fetch)(`${this.options.baseUrl ?? "https://api.github.com"}/repos/${repo.owner}/${repo.name}${path}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(etag ? { "if-none-match": etag } : {}),
      },
    });
    this.noteLimit(repo.owner, res);
    if (res.status === 304) return { items: [], etag, notModified: true };
    if (res.status === 404) return { items: [] };
    if (!res.ok) throw new Error(`GitHub GET ${path} returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const items = (await res.json()) as Payload[];
    return { items: Array.isArray(items) ? items : [], etag: res.headers.get("etag") ?? undefined };
  }

  issuesSince(repo: { owner: string; name: string }, since: string, etag?: string) {
    return this.get(repo, `/issues?since=${encodeURIComponent(since)}&state=all&sort=updated&direction=asc&per_page=100`, etag);
  }
  issueCommentsSince(repo: { owner: string; name: string }, since: string, etag?: string) {
    return this.get(repo, `/issues/comments?since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`, etag);
  }
  reviewCommentsSince(repo: { owner: string; name: string }, since: string, etag?: string) {
    return this.get(repo, `/pulls/comments?since=${encodeURIComponent(since)}&sort=updated&direction=asc&per_page=100`, etag);
  }
  pullsUpdated(repo: { owner: string; name: string }, etag?: string) {
    return this.get(repo, `/pulls?state=all&sort=updated&direction=desc&per_page=100`, etag);
  }
  async reviewsFor(repo: { owner: string; name: string }, pull: number) {
    return (await this.get(repo, `/pulls/${pull}/reviews?per_page=100`)).items;
  }
  issueEvents(repo: { owner: string; name: string }, etag?: string) {
    return this.get(repo, `/issues/events?per_page=100`, etag);
  }
}

/** Test double: fixed lists, filtered by `since` on update time like the real endpoints. */
export class FakeGitHubActivity implements GitHubActivityApi {
  reviewCalls: number[] = [];
  /** Per owner; tests set it to make a limit run low. */
  limits: Record<string, GitHubRateLimit> = {};
  constructor(
    private readonly data: {
      repos?: { owner: string; name: string }[];
      issues?: Payload[];
      issueComments?: Payload[];
      reviewComments?: Payload[];
      pulls?: Payload[];
      reviews?: Record<number, Payload[]>;
      issueEvents?: Payload[];
    } = {},
  ) {}
  private since(items: Payload[] | undefined, since: string): GitHubActivityPage {
    return { items: (items ?? []).filter((x) => String(x.updated_at ?? x.created_at ?? "") >= since) };
  }
  async repositories() {
    return this.data.repos ?? [];
  }
  async issuesSince(_repo: { owner: string; name: string }, since: string) {
    return this.since(this.data.issues, since);
  }
  async issueCommentsSince(_repo: { owner: string; name: string }, since: string) {
    return this.since(this.data.issueComments, since);
  }
  async reviewCommentsSince(_repo: { owner: string; name: string }, since: string) {
    return this.since(this.data.reviewComments, since);
  }
  async pullsUpdated() {
    return { items: this.data.pulls ?? [] };
  }
  async reviewsFor(_repo: { owner: string; name: string }, pull: number) {
    this.reviewCalls.push(pull);
    return this.data.reviews?.[pull] ?? [];
  }
  async issueEvents() {
    return { items: this.data.issueEvents ?? [] };
  }
  rateLimit(owner: string) {
    return this.limits[owner];
  }
}

/** GitHub OAuth for linking a person's GitHub account to their Kiln identity. */
export function githubOAuthUrl(input: { clientId: string; redirectUri: string; state: string; baseUrl?: string }) {
  const q = new URLSearchParams({ client_id: input.clientId, redirect_uri: input.redirectUri, state: input.state, scope: "read:user user:email repo" });
  return `${input.baseUrl ?? "https://github.com"}/login/oauth/authorize?${q}`;
}

/**
 * Where an app is installed; `webUrl` is the GitHub host (default https://github.com). GitHub
 * Enterprise (ghe.com and GitHub Enterprise Server) scopes an app's pages by owner —
 * `/apps/<owner>/<slug>` — whereas github.com uses a bare `/apps/<slug>` (slugs are globally unique
 * there, so an owner segment 404s). `owner` is the app's owner login from the stored app; `state` is
 * dropped from the query when empty (a plain "manage installations" link carries none).
 */
export function githubAppInstallUrl(owner: string | undefined, appSlug: string, state: string, webUrl = "https://github.com") {
  const base = webUrl.replace(/\/+$/, "");
  const path = base === "https://github.com" || !owner ? `/apps/${appSlug}` : `/apps/${encodeURIComponent(owner)}/${appSlug}`;
  const query = state ? `?state=${encodeURIComponent(state)}` : "";
  return `${base}${path}/installations/new${query}`;
}

/** `webUrl`/`apiUrl`: a GitHub Enterprise Server (default github.com / api.github.com). */
export async function githubExchangeCode(input: { clientId: string; clientSecret: string; code: string; redirectUri: string; webUrl?: string; apiUrl?: string; fetch?: Fetch }): Promise<{ accessToken: string; login: string; email?: string }> {
  const doFetch = input.fetch ?? fetch;
  const hosts = githubHosts({ web: input.webUrl, api: input.apiUrl });
  const res = await doFetch(`${hosts.web}/login/oauth/access_token`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: input.clientId, client_secret: input.clientSecret, code: input.code, redirect_uri: input.redirectUri }),
  });
  const body = (await res.json()) as { access_token?: string; error?: string };
  if (!body.access_token) throw new Error(`GitHub OAuth failed: ${body.error ?? res.status}`);
  const me = (await (await doFetch(`${hosts.api}/user`, { headers: { authorization: `Bearer ${body.access_token}`, accept: "application/vnd.github+json" } })).json()) as { login: string; email?: string };
  return { accessToken: body.access_token, login: me.login, email: me.email ?? undefined };
}

/** What GitHub hands back when a manifest becomes an app: everything Kiln needs to act as it. */
export type GitHubAppCredentials = { appId: string; slug: string; privateKey: string; webhookSecret: string; clientId?: string; clientSecret?: string; owner?: string; htmlUrl?: string };

/** Turns a GitHub App manifest into an app (POST /app-manifests/{code}/conversions). */
export interface GitHubManifestClient {
  convert(code: string): Promise<GitHubAppCredentials>;
}

/**
 * The app Kiln asks GitHub to create: the permissions agents and reviews need, every event
 * automations listen to, webhooks to the API, and a setup URL that brings the installation back.
 */
export function githubAppManifest(input: { name: string; publicUrl: string; webUrl: string; githubUrl?: string }) {
  const api = input.publicUrl.replace(/\/$/, "");
  return {
    name: input.name.slice(0, 34),
    url: input.webUrl,
    hook_attributes: { url: `${api}/webhooks/github`, active: true },
    redirect_url: `${api}/oauth/github/app/callback`,
    setup_url: `${api}/oauth/github/app/installed`,
    callback_urls: [`${api}/api/v1/auth/github/callback`],
    setup_on_update: true,
    // GitHub Enterprise (GHE.com and Enterprise Server) rejects a private manifest that requests org-level
    // permissions (members) with "Public cannot be private"; there "public" means installable by other
    // accounts of the same enterprise. On github.com the app stays private to its owner.
    public: Boolean(input.githubUrl) && input.githubUrl!.replace(/\/+$/, "") !== "https://github.com",
    default_permissions: { contents: "write", issues: "write", pull_requests: "write", checks: "write", statuses: "read", actions: "read", metadata: "read", members: "read", vulnerability_alerts: "read" },
    default_events: ["issues", "issue_comment", "pull_request", "pull_request_review", "pull_request_review_comment", "check_suite", "check_run", "status", "workflow_run", "push", "dependabot_alert"],
  };
}

/** Where the browser posts the manifest: a personal account, or an organization when `org` is set. */
export function githubManifestAction(state: string, org?: string, baseUrl = "https://github.com") {
  const path = org ? `/organizations/${encodeURIComponent(org)}/settings/apps/new` : "/settings/apps/new";
  return `${baseUrl}${path}?state=${encodeURIComponent(state)}`;
}

export class HttpGitHubManifests implements GitHubManifestClient {
  constructor(private readonly opts: { apiUrl?: string; fetch?: Fetch } = {}) {}

  async convert(code: string): Promise<GitHubAppCredentials> {
    const r = await jsonRequest<{ id: number; slug: string; pem: string; webhook_secret: string; client_id?: string; client_secret?: string; owner?: { login: string }; html_url?: string }>(
      "GitHub",
      this.opts.fetch ?? fetch,
      "POST",
      `${this.opts.apiUrl ?? "https://api.github.com"}/app-manifests/${encodeURIComponent(code)}/conversions`,
      { accept: "application/vnd.github+json" },
    );
    if (!r?.id || !r.pem) throw new Error("GitHub did not return the app; the code may have expired (it is valid for an hour)");
    return { appId: String(r.id), slug: r.slug, privateKey: r.pem, webhookSecret: r.webhook_secret, clientId: r.client_id, clientSecret: r.client_secret, owner: r.owner?.login, htmlUrl: r.html_url };
  }
}

/** Test double: every code converts to the same app. */
export class FakeGitHubManifests implements GitHubManifestClient {
  readonly codes: string[] = [];
  /** The app the next conversion returns; tests set it to create a second app. */
  next: GitHubAppCredentials;
  constructor(app: GitHubAppCredentials = { appId: "4242", slug: "kiln-test", privateKey: "-----BEGIN RSA PRIVATE KEY-----\nfake\n-----END RSA PRIVATE KEY-----\n", webhookSecret: "whsec-fake", owner: "acme" }) {
    this.next = app;
  }
  async convert(code: string) {
    this.codes.push(code);
    if (code === "expired") throw new Error("GitHub did not return the app; the code may have expired (it is valid for an hour)");
    return this.next;
  }
}

/** The forge's review id, when the payload carries a whole positive number (this package has no zod; the payload is otherwise untyped). */
function reviewIdOf(id: unknown): number | undefined {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? id : undefined;
}
