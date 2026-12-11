import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FakeForge, type PullRequest } from "@kiln/integrations";
import { bedrockApiKey } from "./bedrock-key";

/**
 * A real Kiln on this machine, for the live stack test: the API as its own process (as `pnpm dev:api` starts it),
 * real agents in Docker sandboxes behind the egress proxy, and a git-backed forge on disk that the sandboxes clone
 * from and push to. Nothing leaves the machine except the model calls.
 */
const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
export const REPO = { owner: "acme", name: "web" };

export type RunView = {
  id: string;
  status: string;
  agent?: string;
  error?: { code?: string; message?: string };
  artifacts?: { kind: string; key?: string; name?: string; url?: string }[];
};
export type TaskView = {
  id: string;
  state: string;
  blockedReason?: string;
  retryAt?: string;
  pr?: { repo: string; number: number; url: string };
  messages?: { role: string; text: string }[];
  runs: RunView[];
  gates: { id: string; kind: string; state: string; title: string }[];
};

const LIVE_RUN = ["queued", "claimed", "running", "paused"];
const RESTING = ["handed_off", "blocked", "complete", "cancelled", "failed"];

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
}

/** Model credentials for the agents: AWS keys become a short-term Bedrock key for the team; a Claude token or API key goes to the server. */
function credentials(env: NodeJS.ProcessEnv) {
  const server: Record<string, string> = {};
  for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"]) if (env[k]) server[k] = env[k]!;
  const region = env.AWS_REGION ?? env.AWS_DEFAULT_REGION ?? "us-east-1";
  const bedrock =
    env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY
      ? {
          apiKey: bedrockApiKey({
            accessKeyId: env.AWS_ACCESS_KEY_ID,
            secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
            sessionToken: env.AWS_SESSION_TOKEN,
            region,
          }),
          region,
        }
      : undefined;
  if (!bedrock && !Object.keys(server).length)
    throw new Error("No model credentials: set AWS access keys (Bedrock), CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY. `pnpm test:stack` does this for you.");
  return { server, bedrock };
}

export class Stack {
  private api?: ChildProcess;
  url = "";
  /** Set by `attach`: an API token of a Kiln that is already running somewhere, and the factory to file tasks in. */
  private token?: string;
  private factory = "web";
  readonly forgeDir: string;
  readonly logFile: string;

  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true });
    this.forgeDir = join(dir, "forge");
    this.logFile = join(dir, "api.log");
  }

  /**
   * Uses a Kiln that is already deployed instead of starting one: tasks go to `factory`, whose repository holds the
   * sample shop (see `pnpm test:stack seed`). Nothing is started or stopped on this machine.
   */
  async attach(url: string, token: string | undefined, factory: string) {
    if (!token) throw new Error("KILN_STACK_TOKEN is not set: create an API token in Kiln (Settings, API tokens) that may send to the test factory.");
    this.url = url.replace(/\/+$/, "");
    this.token = token;
    this.factory = factory;
    const health = await fetch(`${this.url}/api/v1/health`).then(
      (r) => r.status,
      (e: Error) => e.message,
    );
    if (health !== 200) throw new Error(`Kiln at ${this.url} did not answer its health check (${health}). Is it reachable from this machine (VPN)?`);
    const factories = await this.call<{ id: string }[]>("GET", "/api/v1/factories");
    if (!factories.some((f) => f.id === factory))
      throw new Error(`Kiln at ${this.url} has no factory "${factory}" this token can see; it sees: ${factories.map((f) => f.id).join(", ") || "none"}`);
  }

  private get auth(): Record<string, string> {
    return this.token ? { authorization: `Bearer ${this.token}` } : {};
  }

  /** Seeds the repository, starts the API, stores the model credentials and creates a Simple factory through the wizard. */
  async start(files: Record<string, string>) {
    new FakeForge(this.forgeDir, ["main"], true).createRepo(REPO, files);
    const { server, bedrock } = credentials(process.env);
    const port = await freePort();
    this.url = `http://localhost:${port}`;
    // The server gets no forge, tracker or AWS variables of yours: it must work from what the test gives it.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => !/^(GITHUB_|GITLAB_|LINEAR_|JIRA_|SLACK_|AWS_|KILN_|VERCEL_|NODE_ENV$|CLAUDE_CODE_|ANTHROPIC_)/.test(k)),
    );
    this.api = spawn(process.execPath, ["--import", "tsx", "apps/api/src/main.ts"], {
      cwd: ROOT,
      env: {
        ...inherited,
        ...server,
        PORT: String(port),
        KILN_PUBLIC_URL: this.url,
        KILN_WEB_URL: this.url,
        KILN_DATA_DIR: this.dir,
        KILN_AGENTS: "real",
        KILN_DEV_AUTH: "1",
        KILN_DEMO: "0",
        KILN_TICK_MS: "3000",
        KILN_RUNNER_IMAGE: process.env.KILN_RUNNER_IMAGE ?? "kiln-runner-node:local",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log = createWriteStream(this.logFile);
    this.api.stdout!.pipe(log);
    this.api.stderr!.pipe(log);
    const exited = new Promise<never>((_, fail) =>
      this.api!.once("exit", (code) => fail(new Error(`the API stopped (exit ${code}); see ${this.logFile}\n${this.logTail()}`))),
    );
    exited.catch(() => {});
    await Promise.race([exited, this.healthy()]);
    if (bedrock) await this.call("PUT", "/api/v1/teams/default/model-keys/bedrock", { value: bedrock });
    await this.call("POST", "/api/v1/factories", {
      name: "Web",
      alias: "web",
      repos: [REPO],
      flow: "simple",
      costPreset: process.env.KILN_LIVE_PRESET ?? "efficient",
      selfImprovement: false,
    });
  }

  private async healthy() {
    for (let i = 0; i < 120; i++) {
      if (
        await fetch(`${this.url}/api/v1/health`).then(
          (r) => r.ok,
          () => false,
        )
      )
        return;
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`the API did not come up; see ${this.logFile}`);
  }

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.url}${path}`, {
      method,
      headers: { ...this.auth, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${text.slice(0, 500)}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async file(title: string, body: string) {
    return this.call<TaskView>("POST", "/api/v1/work-items", { factory: this.factory, title, body });
  }

  task(id: string) {
    return this.call<TaskView>("GET", `/api/v1/work-items/${id}`);
  }

  /** Waits until the task rests: no run is working and its state did not change between two looks 10 seconds apart. */
  async settled(id: string, ms: number) {
    const start = Date.now();
    let quiet = "";
    for (;;) {
      const t = await this.task(id);
      const resting = t.runs.length > 0 && !t.runs.some((r) => LIVE_RUN.includes(r.status)) && RESTING.includes(t.state) && !t.retryAt;
      const key = `${t.state}/${t.runs.map((r) => r.status).join(",")}`;
      if (resting && quiet === key) return t;
      quiet = resting ? key : "";
      if (Date.now() - start > ms) throw new Error(`the task did not come to rest in ${Math.round(ms / 60000)} minutes\n${describe(t)}`);
      await new Promise((r) => setTimeout(r, 10_000));
    }
  }

  /** Everything a run's agent said, called and got back, as text. */
  async transcript(runId: string) {
    const events = await this.call<{ type: string; text?: string }[]>("GET", `/api/v1/runs/${runId}/events`);
    return events.map((e) => `${e.type} ${e.text ?? ""}`).join("\n");
  }

  /** Pull requests as the forge has them (the API keeps them in forge.json). */
  pulls(): PullRequest[] {
    const state = join(this.forgeDir, "forge.json");
    return existsSync(state) ? (JSON.parse(readFileSync(state, "utf8")) as { pulls: PullRequest[] }).pulls : [];
  }

  /** A fresh clone of a branch, as a reviewer would get it. */
  checkout(branch: string, name: string) {
    const dir = join(this.dir, "checkouts", name);
    execFileSync("git", ["clone", "-q", "-b", branch, join(this.forgeDir, REPO.owner, `${REPO.name}.git`), dir]);
    return dir;
  }

  /** The bytes behind an evidence link such as `<web>/files/<key>`. */
  async evidence(key: string) {
    const res = await fetch(`${this.url}/api/v1/files/${key}`, { headers: this.auth });
    return { status: res.status, bytes: res.ok ? (await res.arrayBuffer()).byteLength : 0 };
  }

  logTail(lines = 40) {
    return existsSync(this.logFile) ? readFileSync(this.logFile, "utf8").split("\n").slice(-lines).join("\n") : "";
  }

  async stop() {
    if (!this.api) return;
    this.api?.removeAllListeners("exit");
    this.api?.kill("SIGTERM");
    // Sandboxes of this stack's runs: sessions keep theirs until the task closes.
    const ids = execFileSync("docker", ["ps", "-aq", "--filter", "label=kiln.sandbox=1"], { encoding: "utf8" }).split("\n").filter(Boolean);
    const mine = ids.filter((id) =>
      execFileSync("docker", ["inspect", "-f", "{{range .Mounts}}{{.Source}} {{end}}", id], { encoding: "utf8" }).includes(this.forgeDir),
    );
    if (mine.length) execFileSync("docker", ["rm", "-f", ...mine], { stdio: "ignore" });
  }
}

/** What a person needs to see when a task did not end as expected. */
export function describe(t: TaskView) {
  return [
    `task ${t.id}: state ${t.state}${t.blockedReason ? ` (${t.blockedReason})` : ""}${t.retryAt ? `, retry at ${t.retryAt}` : ""}, pull request ${t.pr ? `#${t.pr.number}` : "none"}`,
    ...t.runs.map(
      (r) =>
        `  run ${r.id} ${r.agent ?? ""}: ${r.status}${r.error ? ` ${r.error.code ?? ""} ${r.error.message ?? ""}` : ""}; artifacts ${(r.artifacts ?? []).map((a) => `${a.kind}:${(a.key ?? a.url ?? "").split("/").pop()}`).join(", ") || "none"}`,
    ),
    ...t.gates.map((g) => `  gate ${g.kind} ${g.state}: ${g.title}`),
    ...(t.messages ?? []).slice(-6).map((m) => `  ${m.role}: ${m.text.replace(/\s+/g, " ").slice(0, 300)}`),
  ].join("\n");
}
