import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type ForgeKind = "github" | "gitlab" | "azure_devops" | "bitbucket";
export type RepoRef = { owner: string; name: string; forge?: ForgeKind };
export const repoKey = (r: RepoRef) => `${r.owner}/${r.name}`;

export type PullRequest = {
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  head: string;
  base: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  labels: string[];
  author: string;
  mergedBy?: string;
  mergedAt?: string;
  headSha?: string;
  /** The commit a merge made on the base branch. */
  mergeSha?: string;
  /** The base branch's commit the forge compared against. */
  baseSha?: string;
  /** Whether the forge can merge it as is; `null` while the forge is still working it out. */
  mergeable?: boolean | null;
  /** The forge's reason, on GitHub `clean`, `dirty` (conflicts), `behind` (base must be up to date), `blocked`, `unstable` or `unknown`. */
  mergeableState?: string;
};

export type ForgeIssue = { repo: string; number: number; url: string; title: string; body: string; labels: string[]; state: "open" | "closed" };

/** One changed file of a pull request; `patch` is the unified diff from the first hunk on. */
export type PullRequestFile = {
  path: string;
  previousPath?: string;
  status: "added" | "modified" | "removed" | "renamed";
  additions: number;
  deletions: number;
  patch?: string;
};

export type ReviewComment = { path: string; line: number; side?: "LEFT" | "RIGHT"; body: string };
export type ReviewInput = { event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"; body?: string; comments?: ReviewComment[] };

/**
 * The forge as one person, with their own token: what a review or merge started from Kiln
 * runs as, so the forge records that person. Agent identities are refused (ADR-008, ADR-010).
 */
export interface PersonForge {
  login(): Promise<string>;
  submitReview(repo: RepoRef, number: number, input: ReviewInput): Promise<{ id: string; url: string }>;
  merge(repo: RepoRef, number: number): Promise<PullRequest>;
}

/** `createRepository` was asked for a name that is taken; Studio never adopts an existing repository as one it created. */
export class RepositoryExistsError extends Error {
  constructor(readonly repo: string) {
    super(`repository ${repo} already exists`);
    this.name = "RepositoryExistsError";
  }
}

/** A forge API call that failed with an HTTP status. */
export class ForgeHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ForgeHttpError";
  }
}

export class AgentIdentityError extends Error {
  constructor(login: string) {
    super(`${login} is an agent identity; agents cannot review or merge`);
  }
}

const isAgentLogin = (login: string, type?: string) => type === "Bot" || /^kiln-agent|\[bot\]$/.test(login);

export type CheckStatus = { status: "success" | "failure" | "pending"; runs: { name: string; conclusion: string }[] };

export interface Forge {
  readonly name: string;
  cloneUrl(repo: RepoRef, token?: string): string;
  /** A short-lived credential a sandbox clones and pushes this repository with (GitHub: a repo-scoped installation token). */
  sandboxToken?(repo: RepoRef): Promise<string | undefined>;
  /**
   * What a sandbox's CLI tools (gh) get for these repositories: read-only credentials as env, and
   * API hosts the sandbox must reach besides the clone host. Undefined when the forge has none to give.
   */
  agentAccess?(repos: RepoRef[]): Promise<{ env: Record<string, string>; hosts: string[] } | undefined>;
  openPullRequest(input: {
    repo: RepoRef;
    head: string;
    base?: string;
    title: string;
    body: string;
    labels?: string[];
    draft?: boolean;
    author?: string;
  }): Promise<PullRequest>;
  updatePullRequest(repo: RepoRef, number: number, patch: { title?: string; body?: string; draft?: boolean }): Promise<PullRequest>;
  getPullRequest(repo: RepoRef, number: number): Promise<PullRequest | undefined>;
  listPullRequests(repo: RepoRef, filter?: { state?: "open" | "closed" | "merged" | "all"; head?: string }): Promise<PullRequest[]>;
  comment(repo: RepoRef, number: number, body: string): Promise<{ id: string; url: string }>;
  /** The comments on an issue or pull request, oldest first (how Kiln finds a comment it posted before). */
  listComments?(repo: RepoRef, number: number): Promise<{ id: string; body: string }[]>;
  addLabels(repo: RepoRef, number: number, labels: string[]): Promise<void>;
  checks(repo: RepoRef, ref: string): Promise<CheckStatus>;
  createIssue(repo: RepoRef, input: { title: string; body: string; labels?: string[] }): Promise<ForgeIssue>;
  getIssue(repo: RepoRef, number: number): Promise<ForgeIssue | undefined>;
  /** Read every file under `dir` at `ref`: how definition trees are pulled from config repos. */
  readTree(repo: RepoRef, ref?: string, dir?: string): Promise<Record<string, string>>;
  /**
   * Write files to a branch without a checkout, in one commit (the branch is created when it is missing), and return
   * for each a URL the forge shows to anyone who can read the repository: how screenshots get into a pull request.
   */
  publishFiles?(repo: RepoRef, input: { branch: string; message: string; files: { path: string; content: Uint8Array }[] }): Promise<{ path: string; url: string }[]>;
  /** Create a repository label if it is missing (routing labels such as factory:<alias>). */
  ensureLabel?(repo: RepoRef, name: string, opts?: { color?: string; description?: string }): Promise<void>;
  deleteLabel?(repo: RepoRef, name: string): Promise<void>;
  /** Report a check (e.g. kiln/factory-config) on a commit. */
  createCheckRun?(repo: RepoRef, input: CheckRunInput): Promise<{ id: string }>;
  /** The changed files of a pull request, read with the forge's own identity. */
  pullRequestFiles?(repo: RepoRef, number: number): Promise<PullRequestFile[]>;
  /** Act as a person with their own token (see PersonForge). */
  asPerson?(token: string): PersonForge;
  /** An empty repository (Studio: a template App's first push). Throws RepositoryExistsError when the name is taken. */
  createRepository?(input: { owner: string; name: string; private: boolean; description?: string }): Promise<{ repo: RepoRef; url: string }>;
  /** Close a pull request without merging it. */
  closePullRequest?(repo: RepoRef, number: number): Promise<PullRequest>;
}

export type CheckRunInput = {
  name: string;
  headSha: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "action_required";
  title: string;
  summary: string;
  text?: string;
  detailsUrl?: string;
};

const git = (cwd: string, args: string[], env: Record<string, string> = {}) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }).toString();

/** On macOS `/bin/sh` is a shim that starts bash a second time; hooks skip it. */
const HOOK_SHELL = process.platform === "darwin" && existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh";

/** Temporary directories the Fakes made in this process; removed when it exits. */
const scratch = new Set<string>();
process.once("exit", () => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/**
 * Seeded bare repositories by their files, built once per process. A new repository is a copy of
 * one (no git processes), so every test setup does not init, commit and push again.
 */
const seeds = new Map<string, string>();

function seedTemplate(files: Record<string, string>): string {
  const key = JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  const cached = seeds.get(key);
  if (cached && existsSync(cached)) return cached;
  const dir = mkdtempSync(join(tmpdir(), "kiln-seed-"));
  scratch.add(dir);
  const bare = join(dir, "seed.git");
  const work = join(dir, "work");
  mkdirSync(work);
  git(dir, ["init", "-q", "--bare", "-b", "main", bare]);
  git(work, ["init", "-q", "-b", "main"]);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  git(work, ["add", "-A"]);
  git(work, ["-c", "user.name=seed", "-c", "user.email=seed@kiln.test", "commit", "-q", "-m", "initial commit"]);
  git(work, ["push", "-q", bare, "main"]);
  rmSync(work, { recursive: true, force: true });
  seeds.set(key, bare);
  return bare;
}

/**
 * A code forge backed by real bare git repositories on disk, so tests push, branch and merge
 * actual commits. Agent pushes to protected branches are rejected by a pre-receive hook, the
 * same way branch protection rejects them on GitHub.
 */
export class FakeForge implements Forge {
  readonly name = "fake";
  readonly root: string;
  readonly pulls: PullRequest[] = [];
  readonly issues: ForgeIssue[] = [];
  readonly comments: { repo: string; number: number; body: string; id: string }[] = [];
  readonly labels = new Map<string, Set<string>>();
  readonly checkRuns: (CheckRunInput & { repo: string; id: string })[] = [];
  private readonly checkStatus = new Map<string, CheckStatus>();
  private readonly counters = new Map<string, number>();
  private readonly listeners: ((e: { type: "merged" | "closed"; pr: PullRequest }) => void)[] = [];

  constructor(
    root?: string,
    private readonly protectedBranches = ["main"],
    private readonly persistState = false,
  ) {
    if (root) this.root = root;
    else scratch.add((this.root = mkdtempSync(join(tmpdir(), "kiln-forge-"))));
    const state = join(this.root, "forge.json");
    if (persistState && existsSync(state)) {
      const saved = JSON.parse(readFileSync(state, "utf8")) as {
        pulls: PullRequest[];
        issues: ForgeIssue[];
        comments: FakeForge["comments"];
        counters: [string, number][];
      };
      this.pulls.push(...saved.pulls);
      this.issues.push(...saved.issues);
      this.comments.push(...saved.comments);
      for (const [k, v] of saved.counters) this.counters.set(k, v);
    }
  }

  private persist() {
    if (!this.persistState) return;
    writeFileSync(
      join(this.root, "forge.json"),
      JSON.stringify({ pulls: this.pulls, issues: this.issues, comments: this.comments, counters: [...this.counters] }),
    );
  }

  /** Files written with `publishFiles`, newest last. */
  readonly published: { repo: string; branch: string; path: string; bytes: number }[] = [];

  async publishFiles(repo: RepoRef, input: { branch: string; message: string; files: { path: string; content: Uint8Array }[] }) {
    const key = `${repo.owner}/${repo.name}`;
    for (const f of input.files) this.published.push({ repo: key, branch: input.branch, path: f.path, bytes: f.content.byteLength });
    return input.files.map((f) => ({ path: f.path, url: `https://forge.test/${key}/blob/${input.branch}/${f.path}?raw=true` }));
  }

  hasRepo(repo: RepoRef) {
    return existsSync(join(this.bare(repo), "HEAD"));
  }

  listRepos(): string[] {
    if (!existsSync(this.root)) return [];
    return readdirSync(this.root).flatMap((owner) => {
      const dir = join(this.root, owner);
      if (!statSync(dir).isDirectory()) return [];
      return readdirSync(dir)
        .filter((n) => n.endsWith(".git"))
        .map((n) => `${owner}/${n.slice(0, -4)}`);
    });
  }

  onEvent(fn: (e: { type: "merged" | "closed"; pr: PullRequest }) => void) {
    this.listeners.push(fn);
  }

  private bare(repo: RepoRef) {
    return join(this.root, repo.owner, `${repo.name}.git`);
  }

  createRepo(repo: RepoRef, files: Record<string, string> = { "README.md": `# ${repo.name}\n` }): string {
    const bare = this.bare(repo);
    if (this.hasRepo(repo)) return bare;
    cpSync(seedTemplate(files), bare, { recursive: true });
    this.protect(bare, this.protectedBranches);
    return bare;
  }

  private initBare(bare: string, protectedBranches: string[]) {
    mkdirSync(bare, { recursive: true });
    git(bare, ["init", "-q", "--bare", "-b", "main"]);
    this.protect(bare, protectedBranches);
  }

  private protect(bare: string, protectedBranches: string[]) {
    const hook = join(bare, "hooks", "pre-receive");
    mkdirSync(join(bare, "hooks"), { recursive: true });
    writeFileSync(
      hook,
      `#!${HOOK_SHELL}
# Branch protection: agents may only push kiln/* branches.
while read old new ref; do
  case "$KILN_PUSH_AS" in agent*)
    case "$ref" in refs/heads/kiln/*) ;; *) echo "protected: agents cannot push $ref" >&2; exit 1 ;; esac ;;
  esac
  ${protectedBranches.map((b) => `if [ "$ref" = "refs/heads/${b}" ] && [ "$KILN_PUSH_AS" != "human" ] && [ "$KILN_PUSH_AS" != "merge" ]; then echo "protected: $ref needs a human merge" >&2; exit 1; fi`).join("\n  ")}
done
`,
    );
    chmodSync(hook, 0o755);
  }

  /** An empty repository with no branch protection, like a new repository on GitHub. */
  async createRepository(input: { owner: string; name: string; private: boolean; description?: string }) {
    const repo: RepoRef = { owner: input.owner, name: input.name };
    if (this.hasRepo(repo)) throw new RepositoryExistsError(repoKey(repo));
    this.initBare(this.bare(repo), []);
    return { repo, url: `https://forge.test/${repoKey(repo)}` };
  }

  async closePullRequest(repo: RepoRef, number: number) {
    return this.close(repo, number);
  }

  cloneUrl(repo: RepoRef): string {
    return this.bare(repo);
  }

  private next(repo: string) {
    const n = (this.counters.get(repo) ?? 0) + 1;
    this.counters.set(repo, n);
    return n;
  }

  branchSha(repo: RepoRef, branch: string): string | undefined {
    try {
      return git(this.bare(repo), ["rev-parse", `refs/heads/${branch}`]).trim();
    } catch {
      return undefined;
    }
  }

  async openPullRequest(input: Parameters<Forge["openPullRequest"]>[0]): Promise<PullRequest> {
    const key = repoKey(input.repo);
    const headSha = this.branchSha(input.repo, input.head);
    if (!headSha) throw new Error(`branch ${input.head} does not exist in ${key}`);
    const existing = this.pulls.find((p) => p.repo === key && p.head === input.head && p.state === "open");
    if (existing) return existing;
    const number = this.next(key);
    const pr: PullRequest = {
      repo: key,
      number,
      url: `https://forge.test/${key}/pull/${number}`,
      title: input.title,
      body: input.body,
      head: input.head,
      base: input.base ?? "main",
      state: "open",
      draft: input.draft ?? false,
      labels: input.labels ?? [],
      author: input.author ?? "kiln-agent[bot]",
      headSha,
    };
    this.pulls.push(pr);
    this.persist();
    return pr;
  }

  async updatePullRequest(repo: RepoRef, number: number, patch: { title?: string; body?: string; draft?: boolean }) {
    const pr = this.pulls.find((p) => p.repo === repoKey(repo) && p.number === number);
    if (!pr) throw new Error(`no pull request ${number}`);
    Object.assign(pr, Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)));
    this.persist();
    return pr;
  }

  async getPullRequest(repo: RepoRef, number: number) {
    const pr = this.pulls.find((p) => p.repo === repoKey(repo) && p.number === number);
    if (pr) pr.headSha = this.branchSha(repo, pr.head) ?? pr.headSha;
    return pr;
  }

  async listPullRequests(repo: RepoRef, filter: { state?: "open" | "closed" | "merged" | "all"; head?: string } = {}) {
    return this.pulls.filter(
      (p) => p.repo === repoKey(repo) && (!filter.state || filter.state === "all" || p.state === filter.state) && (!filter.head || p.head === filter.head),
    );
  }

  async comment(repo: RepoRef, number: number, body: string) {
    const id = `c${this.comments.length + 1}`;
    this.comments.push({ repo: repoKey(repo), number, body, id });
    this.persist();
    return { id, url: `https://forge.test/${repoKey(repo)}/issues/${number}#${id}` };
  }

  async listComments(repo: RepoRef, number: number) {
    return this.comments.filter((c) => c.repo === repoKey(repo) && c.number === number).map(({ id, body }) => ({ id, body }));
  }

  async addLabels(repo: RepoRef, number: number, labels: string[]) {
    const target =
      this.pulls.find((p) => p.repo === repoKey(repo) && p.number === number) ?? this.issues.find((i) => i.repo === repoKey(repo) && i.number === number);
    if (target) target.labels = [...new Set([...target.labels, ...labels])];
    this.persist();
  }

  /** What the forge says about merging a pull request: conflicts (`false`, `dirty`) or a base that must be up to date (`behind`). */
  setMergeable(repo: RepoRef, number: number, mergeable: boolean | null, mergeableState?: string) {
    const pr = this.pulls.find((p) => p.repo === repoKey(repo) && p.number === number);
    if (!pr) throw new Error(`no pull request ${number}`);
    Object.assign(pr, { mergeable, mergeableState, baseSha: this.branchSha(repo, pr.base) });
  }

  setChecks(repo: RepoRef, ref: string, status: CheckStatus) {
    this.checkStatus.set(`${repoKey(repo)}@${ref}`, status);
  }

  async checks(repo: RepoRef, ref: string): Promise<CheckStatus> {
    return this.checkStatus.get(`${repoKey(repo)}@${ref}`) ?? { status: "success", runs: [{ name: "ci", conclusion: "success" }] };
  }

  async createIssue(repo: RepoRef, input: { title: string; body: string; labels?: string[] }) {
    const key = repoKey(repo);
    const number = this.next(key);
    const issue: ForgeIssue = {
      repo: key,
      number,
      url: `https://forge.test/${key}/issues/${number}`,
      title: input.title,
      body: input.body,
      labels: input.labels ?? [],
      state: "open",
    };
    this.issues.push(issue);
    this.persist();
    return issue;
  }

  async getIssue(repo: RepoRef, number: number) {
    return this.issues.find((i) => i.repo === repoKey(repo) && i.number === number);
  }

  async readTree(repo: RepoRef, ref = "main", dir = "") {
    const bare = this.bare(repo);
    const prefix = dir ? `${dir.replace(/\/$/, "")}/` : "";
    const files = git(bare, ["ls-tree", "-r", "--name-only", ref])
      .split("\n")
      .filter((f) => f && f.startsWith(prefix));
    return Object.fromEntries(files.map((f) => [f.slice(prefix.length), git(bare, ["show", `${ref}:${f}`])]));
  }

  async ensureLabel(repo: RepoRef, name: string) {
    const set = this.labels.get(repoKey(repo)) ?? new Set<string>();
    set.add(name);
    this.labels.set(repoKey(repo), set);
  }

  async deleteLabel(repo: RepoRef, name: string) {
    this.labels.get(repoKey(repo))?.delete(name);
  }

  async createCheckRun(repo: RepoRef, input: CheckRunInput) {
    const id = `check_${this.checkRuns.length + 1}`;
    this.checkRuns.push({ ...input, repo: repoKey(repo), id });
    return { id };
  }

  /** Reviews people submitted through `asPerson`, for tests. */
  readonly reviews: (ReviewInput & { repo: string; number: number; by: string; id: string })[] = [];

  /** The token `asPerson` accepts for `login`; stands in for a person's OAuth token. */
  static personToken(login: string) {
    return `fake-gh:${login}`;
  }

  async pullRequestFiles(repo: RepoRef, number: number): Promise<PullRequestFile[]> {
    const pr = await this.getPullRequest(repo, number);
    if (!pr) throw new Error(`no pull request ${number} in ${repoKey(repo)}`);
    const bare = this.bare(repo);
    const range = `refs/heads/${pr.base}...${pr.headSha ?? `refs/heads/${pr.head}`}`;
    const STATUS: Record<string, PullRequestFile["status"]> = { A: "added", M: "modified", D: "removed", R: "renamed" };
    const names = git(bare, ["diff", "--name-status", "-M", range]).trim().split("\n").filter(Boolean);
    const counts = git(bare, ["diff", "--numstat", "-M", range]).trim().split("\n").filter(Boolean);
    return names.map((line, i) => {
      const [code, a, b] = line.split("\t");
      const [add, del] = counts[i]!.split("\t");
      const path = b ?? a!;
      const patch = git(bare, ["diff", "-M", range, "--", ...(b ? [a!, b] : [a!])]);
      return {
        path,
        ...(b ? { previousPath: a } : {}),
        status: STATUS[code![0]!] ?? "modified",
        additions: Number(add) || 0,
        deletions: Number(del) || 0,
        patch: patch.slice(patch.indexOf("@@")).trimEnd(),
      };
    });
  }

  asPerson(token: string): PersonForge {
    const m = /^fake-gh:(.+)$/.exec(token);
    if (!m) throw new Error("not a token this forge issued");
    const login = m[1]!;
    const check = () => {
      if (isAgentLogin(login)) throw new AgentIdentityError(login);
    };
    return {
      login: async () => login,
      submitReview: async (repo, number, input) => {
        check();
        if (!(await this.getPullRequest(repo, number))) throw new Error(`no pull request ${number} in ${repoKey(repo)}`);
        const id = `review_${this.reviews.length + 1}`;
        this.reviews.push({ ...input, repo: repoKey(repo), number, by: login, id });
        return { id, url: `https://forge.test/${repoKey(repo)}/pull/${number}#${id}` };
      },
      merge: async (repo, number) => {
        check();
        return this.merge(repo, number, login);
      },
    };
  }

  /** A person merges a pull request; agents never can. */
  async merge(repo: RepoRef, number: number, by: string): Promise<PullRequest> {
    if (by.startsWith("kiln-agent")) throw new Error("agents cannot merge pull requests");
    const pr = await this.getPullRequest(repo, number);
    if (!pr || pr.state !== "open") throw new Error(`pull request ${number} is not open`);
    const work = mkdtempSync(join(tmpdir(), "kiln-merge-"));
    scratch.add(work);
    git(work, ["clone", "-q", this.bare(repo), "."]);
    git(work, ["checkout", "-q", pr.base]);
    git(work, [
      "-c",
      `user.name=${by}`,
      "-c",
      "user.email=merge@kiln.test",
      "merge",
      "-q",
      "--no-ff",
      `origin/${pr.head}`,
      "-m",
      `Merge #${number}: ${pr.title}`,
    ]);
    git(work, ["push", "-q", "origin", pr.base], { KILN_PUSH_AS: "merge" });
    rmSync(work, { recursive: true, force: true });
    pr.state = "merged";
    pr.mergeSha = this.branchSha(repo, pr.base);
    pr.mergedBy = by;
    pr.mergedAt = new Date().toISOString();
    for (const l of this.listeners) l({ type: "merged", pr });
    this.persist();
    return pr;
  }

  async close(repo: RepoRef, number: number): Promise<PullRequest> {
    const pr = await this.getPullRequest(repo, number);
    if (!pr) throw new Error(`no pull request ${number}`);
    pr.state = "closed";
    for (const l of this.listeners) l({ type: "closed", pr });
    this.persist();
    return pr;
  }
}

type Fetch = typeof fetch;

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** A GHE.com (data residency) tenant: `https://<subdomain>.ghe.com`, whose API is `https://api.<subdomain>.ghe.com`. */
const GHE_COM_WEB = /^https:\/\/(?!api\.)([a-z0-9-]+)\.ghe\.com$/i;
const GHE_COM_API = /^https:\/\/api\.([a-z0-9-]+)\.ghe\.com$/i;

/**
 * The web host and REST API of a GitHub: github.com (api.github.com) by default; a GHE.com tenant
 * (`<sub>.ghe.com`, API `api.<sub>.ghe.com`); or a GitHub Enterprise Server, whose API lives under
 * `<host>/api/v3`. Either one is derived from the other.
 */
export function githubHosts(input: { web?: string; api?: string } = {}): { web: string; api: string } {
  const api = input.api ? trimSlash(input.api) : undefined;
  const web = input.web ? trimSlash(input.web) : api ? webOf(api) : "https://github.com";
  return { web, api: api ?? apiOf(web) };
}

function webOf(api: string) {
  if (api === "https://api.github.com") return "https://github.com";
  const tenant = GHE_COM_API.exec(api);
  return tenant ? `https://${tenant[1]}.ghe.com` : api.replace(/\/api\/v3$/, "");
}

function apiOf(web: string) {
  if (web === "https://github.com") return "https://api.github.com";
  const tenant = GHE_COM_WEB.exec(web);
  return tenant ? `https://api.${tenant[1]}.ghe.com` : `${web}/api/v3`;
}

/** GitHub REST v3. Tokens come from the secrets broker and are scoped to kiln/* branches. */
export class GitHubForge implements Forge {
  readonly name = "github";

  /**
   * `token` gets the request path, so an app can answer with the installation of the repository's
   * owner; `sandboxToken` mints what a sandbox clones and pushes with.
   */
  constructor(
    private readonly options: {
      token: string | ((path: string) => Promise<string> | string);
      sandboxToken?: (repo: RepoRef) => Promise<string>;
      /** A read-only token for an owner's repositories, for the agent's gh CLI (GitHub Apps only). */
      readToken?: (owner: string, repos: string[]) => Promise<string>;
      /** Every repository the credentials can reach, for pickers (GitHub Apps: across their installations). */
      repositories?: () => Promise<{ owner: string; name: string }[]>;
      /** REST API root (default https://api.github.com; GitHub Enterprise Server: `<host>/api/v3`). */
      baseUrl?: string;
      /** Web host repositories are cloned from (default: derived from `baseUrl`). */
      webUrl?: string;
      fetch?: Fetch;
    },
  ) {}

  private hosts() {
    return githubHosts({ web: this.options.webUrl, api: this.options.baseUrl });
  }

  async listRepositories(): Promise<{ owner: string; name: string }[]> {
    return this.options.repositories ? this.options.repositories() : [];
  }

  async agentAccess(repos: RepoRef[]): Promise<{ env: Record<string, string>; hosts: string[] } | undefined> {
    const owner = repos[0]?.owner;
    if (!owner || !this.options.readToken) return undefined;
    const names = repos.filter((r) => r.owner === owner).map((r) => r.name);
    const token = await this.options.readToken(owner, names);
    const { web, api } = this.hosts();
    const host = new URL(web).hostname;
    const apiHost = new URL(api).hostname;
    // gh reads GH_TOKEN for github.com and *.ghe.com, GH_ENTERPRISE_TOKEN for Enterprise Server.
    const tokenVar = host === "github.com" || host.endsWith(".ghe.com") ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN";
    return { env: { GH_HOST: host, [tokenVar]: token }, hosts: apiHost === host ? [] : [apiHost] };
  }

  async sandboxToken(repo: RepoRef): Promise<string | undefined> {
    if (this.options.sandboxToken) return this.options.sandboxToken(repo);
    return typeof this.options.token === "string" ? this.options.token : undefined;
  }

  private async api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const doFetch = this.options.fetch ?? fetch;
    const res = await doFetch(`${this.hosts().api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${typeof this.options.token === "string" ? this.options.token : await this.options.token(path)}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (res.status === 404) return undefined as T;
    if (!res.ok) throw new ForgeHttpError(res.status, `GitHub ${method} ${path} returned ${res.status}: ${await res.text()}`);
    return (res.status === 204 ? undefined : await res.json()) as T;
  }

  async publishFiles(repo: RepoRef, input: { branch: string; message: string; files: { path: string; content: Uint8Array }[] }) {
    const base = `/repos/${repo.owner}/${repo.name}/git`;
    const tip = (await this.api<{ object?: { sha?: string } } | undefined>("GET", `${base}/ref/heads/${input.branch}`))?.object?.sha;
    const parentTree = tip ? (await this.api<{ tree?: { sha?: string } } | undefined>("GET", `${base}/commits/${tip}`))?.tree?.sha : undefined;
    const entries: { path: string; mode: string; type: string; sha: string }[] = [];
    for (const f of input.files) {
      const blob = await this.api<{ sha: string }>("POST", `${base}/blobs`, { content: Buffer.from(f.content).toString("base64"), encoding: "base64" });
      entries.push({ path: f.path, mode: "100644", type: "blob", sha: blob.sha });
    }
    const tree = await this.api<{ sha: string }>("POST", `${base}/trees`, { ...(parentTree ? { base_tree: parentTree } : {}), tree: entries });
    // A new branch starts from a commit of its own: it shares nothing with the code.
    const commit = await this.api<{ sha: string }>("POST", `${base}/commits`, { message: input.message, tree: tree.sha, parents: tip ? [tip] : [] });
    if (tip) await this.api("PATCH", `${base}/refs/heads/${input.branch}`, { sha: commit.sha });
    else await this.api("POST", `${base}/refs`, { ref: `refs/heads/${input.branch}`, sha: commit.sha });
    // Pinned to the commit, so the picture a description shows never changes.
    const path = (p: string) => p.split("/").map(encodeURIComponent).join("/");
    return input.files.map((f) => ({ path: f.path, url: `${this.hosts().web}/${repo.owner}/${repo.name}/blob/${commit.sha}/${path(f.path)}?raw=true` }));
  }

  private pr(repo: RepoRef, p: Record<string, any>): PullRequest {
    return {
      repo: repoKey(repo),
      number: p.number,
      url: p.html_url,
      title: p.title,
      body: p.body ?? "",
      head: p.head.ref,
      base: p.base.ref,
      state: p.merged_at ? "merged" : p.state,
      draft: Boolean(p.draft),
      labels: (p.labels ?? []).map((l: { name: string }) => l.name),
      author: p.user?.login ?? "",
      mergedBy: p.merged_by?.login,
      mergedAt: p.merged_at ?? undefined,
      headSha: p.head.sha,
      ...(p.base?.sha ? { baseSha: p.base.sha } : {}),
      ...(p.merged_at && p.merge_commit_sha ? { mergeSha: p.merge_commit_sha } : {}),
      ...(p.mergeable !== undefined ? { mergeable: p.mergeable } : {}),
      ...(p.mergeable_state ? { mergeableState: p.mergeable_state } : {}),
    };
  }

  cloneUrl(repo: RepoRef, token?: string) {
    const web = new URL(this.hosts().web);
    if (token) {
      web.username = "x-access-token";
      web.password = token;
    }
    return `${trimSlash(web.toString())}/${repoKey(repo)}.git`;
  }

  private readonly defaultBranches = new Map<string, string>();

  /** The repository's default branch (main, master, prod …), looked up once. */
  async defaultBranch(repo: RepoRef): Promise<string> {
    const key = repoKey(repo);
    if (!this.defaultBranches.has(key))
      this.defaultBranches.set(key, (await this.api<{ default_branch?: string } | undefined>("GET", `/repos/${key}`))?.default_branch ?? "main");
    return this.defaultBranches.get(key)!;
  }

  async openPullRequest(input: Parameters<Forge["openPullRequest"]>[0]) {
    const p = await this.api<Record<string, any>>("POST", `/repos/${repoKey(input.repo)}/pulls`, {
      head: input.head,
      base: input.base ?? (await this.defaultBranch(input.repo)),
      title: input.title,
      body: input.body,
      draft: input.draft ?? false,
    });
    if (input.labels?.length) await this.addLabels(input.repo, p.number, input.labels);
    return this.pr(input.repo, { ...p, labels: (input.labels ?? []).map((name) => ({ name })) });
  }

  async updatePullRequest(repo: RepoRef, number: number, patch: { title?: string; body?: string; draft?: boolean }) {
    return this.pr(repo, await this.api("PATCH", `/repos/${repoKey(repo)}/pulls/${number}`, patch));
  }

  async getPullRequest(repo: RepoRef, number: number) {
    const p = await this.api<Record<string, any> | undefined>("GET", `/repos/${repoKey(repo)}/pulls/${number}`);
    return p ? this.pr(repo, p) : undefined;
  }

  async listPullRequests(repo: RepoRef, filter: { state?: "open" | "closed" | "merged" | "all"; head?: string } = {}) {
    const state = filter.state === "merged" ? "closed" : (filter.state ?? "open");
    const head = filter.head ? `&head=${repo.owner}:${encodeURIComponent(filter.head)}` : "";
    const list = await this.api<Record<string, any>[]>("GET", `/repos/${repoKey(repo)}/pulls?state=${state}${head}&per_page=100`);
    return (list ?? []).map((p) => this.pr(repo, p)).filter((p) => filter.state !== "merged" || p.state === "merged");
  }

  async comment(repo: RepoRef, number: number, body: string) {
    const c = await this.api<{ id: number; html_url: string }>("POST", `/repos/${repoKey(repo)}/issues/${number}/comments`, { body });
    return { id: String(c.id), url: c.html_url };
  }

  async listComments(repo: RepoRef, number: number) {
    const list = await this.api<{ id: number; body?: string }[]>("GET", `/repos/${repoKey(repo)}/issues/${number}/comments?per_page=100`);
    return (list ?? []).map((c) => ({ id: String(c.id), body: c.body ?? "" }));
  }

  async addLabels(repo: RepoRef, number: number, labels: string[]) {
    await this.api("POST", `/repos/${repoKey(repo)}/issues/${number}/labels`, { labels });
  }

  async checks(repo: RepoRef, ref: string): Promise<CheckStatus> {
    const path = `/repos/${repoKey(repo)}/commits/${encodeURIComponent(ref)}`;
    const r = await this.api<{ check_runs: { name: string; status: string; conclusion: string | null }[] }>("GET", `${path}/check-runs?per_page=100`);
    // Commit statuses too: CI servers such as Jenkins report through them, not check runs.
    // An app created by hand without "Commit statuses: read" gets 403 here: that means no statuses, not an error.
    const s = await this.api<{ statuses?: { context: string; state: string }[] } | undefined>("GET", `${path}/status?per_page=100`).catch((err: unknown) => {
      if (err instanceof ForgeHttpError && err.status === 403) return undefined;
      throw err;
    });
    const statusConclusion = (state: string) => (state === "error" ? "failure" : state);
    const runs = [
      ...(r?.check_runs ?? []).map((c) => ({ name: c.name, conclusion: c.conclusion ?? c.status })),
      ...(s?.statuses ?? []).map((x) => ({ name: x.context, conclusion: statusConclusion(x.state) })),
    ];
    const status = runs.some((c) => ["failure", "cancelled", "timed_out"].includes(c.conclusion))
      ? "failure"
      : runs.every((c) => ["success", "neutral", "skipped"].includes(c.conclusion))
        ? "success"
        : "pending";
    return { status, runs };
  }

  async createIssue(repo: RepoRef, input: { title: string; body: string; labels?: string[] }) {
    const i = await this.api<Record<string, any>>("POST", `/repos/${repoKey(repo)}/issues`, input);
    return { repo: repoKey(repo), number: i.number, url: i.html_url, title: i.title, body: i.body ?? "", labels: input.labels ?? [], state: "open" as const };
  }

  async getIssue(repo: RepoRef, number: number) {
    const i = await this.api<Record<string, any> | undefined>("GET", `/repos/${repoKey(repo)}/issues/${number}`);
    return i
      ? {
          repo: repoKey(repo),
          number: i.number,
          url: i.html_url,
          title: i.title,
          body: i.body ?? "",
          labels: (i.labels ?? []).map((l: { name: string }) => l.name),
          state: i.state,
        }
      : undefined;
  }

  async ensureLabel(repo: RepoRef, name: string, opts: { color?: string; description?: string } = {}) {
    const existing = await this.api<{ name: string } | undefined>("GET", `/repos/${repoKey(repo)}/labels/${encodeURIComponent(name)}`);
    if (existing) return;
    await this.api("POST", `/repos/${repoKey(repo)}/labels`, {
      name,
      color: opts.color ?? "5319e7",
      description: opts.description ?? "Routes mentions to a Kiln factory",
    });
  }

  async deleteLabel(repo: RepoRef, name: string) {
    await this.api("DELETE", `/repos/${repoKey(repo)}/labels/${encodeURIComponent(name)}`);
  }

  async createCheckRun(repo: RepoRef, input: CheckRunInput) {
    const r = await this.api<{ id: number }>("POST", `/repos/${repoKey(repo)}/check-runs`, {
      name: input.name,
      head_sha: input.headSha,
      status: input.status,
      ...(input.conclusion ? { conclusion: input.conclusion } : {}),
      ...(input.detailsUrl ? { details_url: input.detailsUrl } : {}),
      output: { title: input.title, summary: input.summary, ...(input.text ? { text: input.text } : {}) },
    });
    return { id: String(r.id) };
  }

  async pullRequestFiles(repo: RepoRef, number: number): Promise<PullRequestFile[]> {
    const out: PullRequestFile[] = [];
    // GitHub lists at most 3000 files, 100 per page.
    for (let page = 1; page <= 30; page++) {
      const list = await this.api<Record<string, any>[] | undefined>("GET", `/repos/${repoKey(repo)}/pulls/${number}/files?per_page=100&page=${page}`);
      for (const f of list ?? []) {
        out.push({
          path: f.filename,
          ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
          status: f.status === "removed" || f.status === "added" || f.status === "renamed" ? f.status : "modified",
          additions: f.additions ?? 0,
          deletions: f.deletions ?? 0,
          ...(f.patch ? { patch: f.patch } : {}),
        });
      }
      if (!list || list.length < 100) break;
    }
    return out;
  }

  asPerson(token: string): PersonForge {
    const as = new GitHubForge({ token, baseUrl: this.options.baseUrl, webUrl: this.options.webUrl, fetch: this.options.fetch });
    let me: Promise<string> | undefined;
    const login = () =>
      (me ??= as.api<{ login: string; type?: string }>("GET", "/user").then((u) => {
        if (!u) throw new Error("GitHub did not accept this account's token; link GitHub again");
        if (isAgentLogin(u.login, u.type)) throw new AgentIdentityError(u.login);
        return u.login;
      }));
    return {
      login,
      submitReview: async (repo, number, input) => {
        await login();
        const r = await as.api<{ id: number; html_url: string }>("POST", `/repos/${repoKey(repo)}/pulls/${number}/reviews`, {
          event: input.event,
          ...(input.body ? { body: input.body } : {}),
          ...(input.comments?.length ? { comments: input.comments.map((c) => ({ path: c.path, line: c.line, side: c.side ?? "RIGHT", body: c.body })) } : {}),
        });
        if (!r) throw new Error(`pull request ${number} was not found in ${repoKey(repo)}`);
        return { id: String(r.id), url: r.html_url };
      },
      merge: async (repo, number) => {
        await login();
        await as.api("PUT", `/repos/${repoKey(repo)}/pulls/${number}/merge`, {});
        const pr = await as.getPullRequest(repo, number);
        if (!pr) throw new Error(`pull request ${number} was not found in ${repoKey(repo)}`);
        return pr;
      },
    };
  }

  /**
   * An empty repository in the organization, or on the token's own account when `owner` is not an
   * organization (POST /orgs/{owner}/repos answers 404). A GitHub App needs `administration: write`.
   */
  async createRepository(input: { owner: string; name: string; private: boolean; description?: string }) {
    const body = { name: input.name, private: input.private, auto_init: false, ...(input.description ? { description: input.description } : {}) };
    type Created = { name: string; owner: { login: string }; html_url: string };
    try {
      const r =
        (await this.api<Created | undefined>("POST", `/orgs/${encodeURIComponent(input.owner)}/repos`, body)) ??
        (await this.api<Created>("POST", "/user/repos", body));
      return { repo: { owner: r.owner.login, name: r.name, forge: "github" as const }, url: r.html_url };
    } catch (err) {
      if (err instanceof ForgeHttpError && err.status === 422 && /already exists/.test(err.message))
        throw new RepositoryExistsError(`${input.owner}/${input.name}`);
      throw err;
    }
  }

  async closePullRequest(repo: RepoRef, number: number) {
    return this.pr(repo, await this.api("PATCH", `/repos/${repoKey(repo)}/pulls/${number}`, { state: "closed" }));
  }

  async readTree(repo: RepoRef, ref = "main", dir = "") {
    const tree = await this.api<{ tree: { path: string; type: string; sha: string }[] }>(
      "GET",
      `/repos/${repoKey(repo)}/git/trees/${encodeURIComponent(ref)}?recursive=1`,
    );
    const prefix = dir ? `${dir.replace(/\/$/, "")}/` : "";
    const out: Record<string, string> = {};
    for (const item of tree?.tree ?? []) {
      if (item.type !== "blob" || !item.path.startsWith(prefix)) continue;
      const blob = await this.api<{ content: string; encoding: string }>("GET", `/repos/${repoKey(repo)}/git/blobs/${item.sha}`);
      out[item.path.slice(prefix.length)] = Buffer.from(blob.content, blob.encoding === "base64" ? "base64" : "utf8").toString("utf8");
    }
    return out;
  }
}
