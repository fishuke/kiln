import { execFileSync } from "node:child_process";
import { StackPreviews } from "./stack-previews";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FakeProvider, type DecisionOutcome, type DecisionProvider } from "@kiln/decide";
import { InMemoryEventBus } from "@kiln/events";
import { adapterFor, type HarnessAdapter } from "@kiln/harness";
import type {
  Chat,
  ConnectionProvider,
  ConnectionProviderId,
  Forge,
  GateMerger,
  GitHubActivityApi,
  GitHubAppCredentials,
  GitHubManifestClient,
  JiraActivityApi,
  Mailer,
  PreviewProvider,
  RepoRef,
  Tracker,
} from "@kiln/integrations";
import { GitHubPoller } from "./github-poll";
import { JiraPoller } from "./jira-poll";
import { isActive } from "./state";
import { ConnectionService, IdentityService } from "./connections";
import { SessionFollowThrough } from "./session-follow-through";
import { ReviewService } from "./reviews";
import { IntegrationHub, type IntegrationAdapters } from "./integration-hub";
import { WebhookSourceService } from "./webhook-sources";
import type { AppRunHost } from "./run-definition";
import type { DockerJanitor, Sandbox, SandboxProvider } from "@kiln/sandbox";
import type { HarnessType } from "@kiln/schema";
import { MemoryObjectStore, MemoryStore, type ObjectStore, type Store } from "@kiln/store";
import { AutomationService } from "./automations";
import { BenchmarkAdmin } from "./benchmark-admin";
import { BenchmarkService } from "./benchmarks";
import { DedupeService } from "./dedupe";
import { GitHubAppService } from "./github-app";
import { OAuthService } from "./oauth";
import { DefinitionChangeService } from "./definition-changes";
import { DefinitionService } from "./definitions";
import { DefinitionEditor } from "./editing";
import { FactoryMetricsService } from "./factory-metrics";
import { FileService } from "./files";
import { GateService } from "./gates";
import { ImprovementService, RuleImprover, type Improver } from "./improvement";
import { InboxService } from "./inbox";
import { MergeGateService } from "./merge-gate";
import { MemoryService } from "./memories";
import { MetricsService } from "./metrics";
import {
  AccountService,
  ChatgptSignIn,
  CredentialPool,
  EnvironmentService,
  HttpMcpProbe,
  McpRegistry,
  type McpProbe,
  NotificationService,
  type EcrTokenProvider,
  SecretVault,
  StorageRouter,
  TeamService,
  UsageService,
  UserService,
  VariableService,
  type BuiltinMcp,
} from "./platform";
import { PlanningService, type Planner } from "./planning";
import { RunQuery } from "./run-query";
import { RunService } from "./runs";
import { ScorerAdmin } from "./scorer-admin";
import { DecisionJudge, ScoringService, type Judge } from "./scoring";
import { SecretsBroker } from "./secrets";
import { SkillService } from "./skills";
import { TaskService } from "./tasks";
import { C, newId, systemClock, type AuditEntry, type Clock, type DecisionLog, type GateQuestion, type Run, type WorkItem } from "./types";
import { WorkerRegistry } from "./workers";
import { Workflow } from "./workflow";
import { FactoryWizard } from "./wizard";

/**
 * Where a run works when it shouldn't get a sandbox of its own: a Studio App's run works in the App's
 * sandbox, in a chat's worktree. `acquire` answers undefined for runs it doesn't take; `release` is
 * called once the agent finished, with the workspace still there, instead of destroying the sandbox.
 */
export interface WorkspaceProvider {
  acquire(run: Run, parent?: Run): Promise<{ sandbox: Sandbox; cwd: string } | undefined>;
  release(run: Run): Promise<void>;
}

export type KilnOptions = {
  workspaces?: WorkspaceProvider;
  /** How long a session's sandbox is kept without a turn before it is destroyed (ADR-021). Default 24 hours. */
  sessionIdleMs?: number;
  /** Studio Apps' definitions, for App runs (ADR-012). */
  apps?: AppRunHost;
  forge: Forge;
  store?: Store;
  objects?: ObjectStore;
  clock?: Clock;
  tracker?: Tracker;
  chat?: Chat;
  preview?: PreviewProvider;
  /** The isolated sandbox backends this server has (ADR-017). There is no host backend; tests register `FakeSandboxProvider` here. */
  sandboxes?: Partial<Record<"docker" | "kubernetes", SandboxProvider>>;
  harness?: (type: HarnessType, agentType: string) => HarnessAdapter;
  decide?: { primary: DecisionProvider; fallback?: DecisionProvider };
  /** ADR-014: the merge gate's own merge capability, from its own credential. Only MergeGateService receives it. */
  gateMerger?: GateMerger;
  judge?: Judge;
  improver?: Improver;
  planner?: Planner;
  /** Where agents reach the API (guard hook, MCP). */
  publicUrl?: string;
  /** Where sandboxes reach this API (the guard, the Kiln MCP server, KILN_URL) when that differs from `publicUrl`, such as a localhost API with Docker sandboxes. */
  sandboxUrl?: string;
  /** Where people open links (inbox, runs). */
  webUrl?: string;
  /** Local development only (KILN_ALLOW_UNSIGNED_WEBHOOKS=1): provider webhooks without a configured secret are accepted unsigned. */
  allowUnsignedWebhooks?: boolean;
  /** Kiln admins (KILN_ADMINS): they get inbox items with no other recipient and review factory merge-gate changes. */
  admins?: string[];
  /** Maps provider identities to people, e.g. { "slack:U024BE7LH": "po@acme.test", "github:alice": "alice@acme.test" }. */
  identities?: Record<string, string>;
  defaultBackend?: "docker" | "kubernetes";
  /** Image for agents without a runner (KILN_RUNNER_IMAGE); it should carry the harness CLIs. */
  defaultImage?: string;
  /**
   * Computer use: the browser MCP server Claude Code agents get (Playwright MCP). `false` turns it
   * off. Default: `npx -y @playwright/mcp@0.0.83`; the sandbox image has `playwright-mcp` installed.
   */
  browserMcp?: { command: string; args?: string[] } | false;
  /** Built-in MCP servers every agent gets once their credentials exist (KILN_DEFAULT_MCPS), such as `grafana`. */
  defaultMcps?: BuiltinMcp[];
  /** GitHub App manifest conversion (default: api.github.com). */
  githubManifests?: GitHubManifestClient;
  /** The GitHub web host for app manifests and install links (GITHUB_URL; default https://github.com). */
  githubUrl?: string;
  /** Its REST API (GITHUB_API_URL; default api.github.com, api.<sub>.ghe.com, or <githubUrl>/api/v3). */
  githubApiUrl?: string;
  /** Called when an admin creates Kiln's GitHub App, so the server can switch its forge to it. */
  onGitHubApp?: (app: GitHubAppCredentials) => void;
  /** An admin removed one of Kiln's own GitHub Apps: stop using it. */
  onGitHubAppRemoved?: (slug: string) => void;
  /** Only this email may sign up as a fresh server's first owner (KILN_OWNER_EMAIL). */
  ownerEmail?: string;
  scoreAllRuns?: boolean;
  autoScore?: boolean;
  replayLimit?: number;
  canaryPercent?: number;
  canaryDays?: number;
  secretKey?: string;
  /**
   * The key KILN_SECRET_KEY replaced (KILN_SECRET_KEY_PREVIOUS). Sealed secrets are read with either and resealed
   * with the new one at startup; run tokens are only ever signed and accepted with the new one.
   */
  previousSecretKey?: string;
  /** Server admins (KILN_ADMIN_EMAILS): users who see every team's audit log, tokens and server secrets. */
  serverAdmins?: string[];
  /** Cleans the Docker host Kiln runs on (the Server page); only with Docker sandboxes. */
  janitor?: Pick<DockerJanitor, "plan" | "run" | "diskUsage">;
  /** Email for notifications (KILN_SMTP_URL). */
  mailer?: Mailer;
  /** Chat adapters for direct-message notifications, by provider key; the main `chat` is used when it is real. */
  chats?: Partial<Record<"slack" | "discord", Chat>>;
  /** ECR pull passwords for aws_ecr registry credentials (default: the AWS CLI). */
  ecr?: EcrTokenProvider;
  /** Root folder for teams' local storage folders (default .data/storage). */
  storageRoot?: string;
  /** Token used when Kiln itself commits to config repos (GitHub App installation token). */
  forgeToken?: string;
  /** Attempts per run for retryable platform errors (default 3). */
  maxRunAttempts?: number;
  /** Waits between those attempts (default 5 s, 20 s, 60 s). */
  retryDelaysMs?: number[];
  /** Local runs that may go at once (KILN_MAX_CONCURRENT_RUNS); more wait in line as `queued`. Unset or 0: no cap. */
  maxConcurrentRuns?: number;
  /** A local run whose agent sends nothing for this long is stopped (KILN_RUN_STALL_MINUTES, default 30). */
  runStallMinutes?: number;
  /** How long a session's run waits for the answer to its agent's question before the agent ends the turn (KILN_QUESTION_WAIT_MINUTES, default 60). */
  questionWaitMinutes?: number;
  /** A local run is stopped after this long (KILN_MAX_RUN_MINUTES, default 240). */
  maxRunMinutes?: number;
  /** How often run time limits are checked against the clock (default 15 s). */
  runWatchdogMs?: number;
  /** How long a stopped agent gets to end before its run gives up on it (default 60 s). */
  runStopGraceMs?: number;
  /** Waits before a stage runs again after a run ended on a temporary error (default 1 to 30 minutes, six times). */
  stageRetryDelaysMs?: number[];
  /** Waits before Kiln tries again to open a session's pull request (default 1, 5, 15 minutes). */
  sessionPrRetryDelaysMs?: number[];
  /** How many restarts in a row may cut off the same stage before the task stops as blocked instead (KILN_RESTART_RESUMES, default 2; 0 never picks up). */
  restartResumes?: number;
  /** A worker that has not sent a heartbeat for this long is no longer connected (default 60 s). */
  workerStaleMs?: number;
  /** Runs nobody claims fail after this long (default 30 min). */
  workerQueueTimeoutMs?: number;
  /** Workspace connections Kiln can make (GitHub, GitLab, Slack, Teams, Discord, Linear, Jira…). */
  connectionProviders?: Partial<Record<ConnectionProviderId, ConnectionProvider>>;
  /** Adapters for providers beyond the primary forge, tracker and chat. */
  adapters?: IntegrationAdapters;
  /** Connects to URL MCP servers when someone tests them (default: streamable HTTP). */
  mcpProbe?: McpProbe;
  /**
   * Reads GitHub activity by polling (ADR-023), for deployments that cannot receive inbound webhooks.
   * When set, the engine polls on `tick()` and feeds the webhook's own pipeline. Default: off.
   */
  githubActivity?: GitHubActivityApi;
  /** How often the GitHub poller runs (KILN_GITHUB_POLL_INTERVAL_MS; default 60 s). */
  githubPollIntervalMs?: number;
  /** How far the first poll of a repository looks back (KILN_GITHUB_POLL_LOOKBACK_MS; default 1 h). */
  githubPollLookbackMs?: number;
  /** Jira activity source for polling when Jira cannot deliver webhooks; answers nothing while Jira is not connected. */
  jiraActivity?: () => JiraActivityApi | undefined;
  /** How often the Jira poller runs (KILN_JIRA_POLL_INTERVAL_MS; default 60 s). */
  jiraPollIntervalMs?: number;
  /** How far the first Jira poll looks back (KILN_JIRA_POLL_LOOKBACK_MS; default 1 h). */
  jiraPollLookbackMs?: number;
  /** Atlassian account id of the factory's Jira user, for polled events. */
  jiraBotAccountId?: () => string | undefined;
  /** The Jira site (JIRA_BROWSE_BASE_URL), for issue links in polled events when the API is the gateway. */
  jiraSiteUrl?: string;
};

/** The composition root: every service, wired to one store, bus and clock. */
export class Kiln {
  readonly store: Store;
  readonly objects: ObjectStore;
  readonly clock: Clock;
  readonly bus: InMemoryEventBus;
  readonly forge: Forge;
  readonly tracker?: Tracker;
  readonly chat?: Chat;
  readonly preview?: PreviewProvider;
  readonly sandboxes: Partial<Record<"docker" | "kubernetes", SandboxProvider>>;
  readonly decide: { primary: DecisionProvider; fallback?: DecisionProvider };
  readonly judge: Judge;
  readonly improver: Improver;
  readonly planner?: Planner;
  readonly secrets: SecretsBroker;
  readonly stopping = new Map<string, "pause" | "cancel" | "interrupt">();

  readonly defs: DefinitionService;
  readonly runs: RunService;
  readonly gates: GateService;
  readonly workflow: Workflow;
  readonly automations: AutomationService;
  readonly scoring: ScoringService;
  readonly improvement: ImprovementService;
  readonly benchmarks: BenchmarkService;
  readonly metrics: MetricsService;
  readonly planning: PlanningService;
  readonly memories: MemoryService;
  readonly skills: SkillService;
  readonly files: FileService;
  readonly tasks: TaskService;
  readonly runQuery: RunQuery;
  readonly workers: WorkerRegistry;
  readonly inbox: InboxService;
  readonly mergeGate: MergeGateService;
  /** Stack previews (ADR-020): a factory's whole stack in one sandbox. */
  readonly stacks: StackPreviews;
  readonly editor: DefinitionEditor;
  readonly definitionChanges: DefinitionChangeService;
  readonly factoryMetrics: FactoryMetricsService;
  readonly scorers: ScorerAdmin;
  readonly benchmarkAdmin: BenchmarkAdmin;
  readonly wizard: FactoryWizard;
  readonly dedupe: DedupeService;
  readonly connections: ConnectionService;
  readonly identities: IdentityService;
  readonly reviews: ReviewService;
  readonly followThrough: SessionFollowThrough;
  readonly webhookSources: WebhookSourceService;
  readonly integrations: IntegrationHub;
  /** GitHub activity poller (ADR-023); present only when `githubActivity` is configured. */
  readonly githubPoll?: GitHubPoller;
  /** Jira activity poller; present only when `jiraActivity` is configured. */
  readonly jiraPoll?: JiraPoller;

  // platform: identity, teams, settings, credentials
  readonly users: UserService;
  readonly teams: TeamService;
  readonly accounts: AccountService;
  readonly vault: SecretVault;
  readonly credentialPool: CredentialPool;
  readonly chatgptSignIn: ChatgptSignIn;
  readonly githubApp: GitHubAppService;
  readonly oauth: OAuthService;
  readonly mcp: McpRegistry;
  readonly mcpProbe: McpProbe;
  readonly environments: EnvironmentService;
  /** Project environments: variables and secrets inherited team → project → factory or App. */
  readonly variables: VariableService;
  readonly usage: UsageService;
  /** Routes artifacts, transcripts and attachments to each team's storage; `objects` is this router. */
  readonly storage: StorageRouter;
  readonly notifications: NotificationService;

  readonly options: KilnOptions;

  constructor(input: KilnOptions) {
    // The merge capability goes to the merge gate alone; it is not kept on `kiln.options`, which every service reads.
    const { gateMerger, ...options } = input;
    this.options = options;
    this.store = options.store ?? new MemoryStore();
    this.storage = new StorageRouter(this, options.objects ?? new MemoryObjectStore());
    this.objects = this.storage;
    this.clock = options.clock ?? systemClock;
    this.bus = new InMemoryEventBus(() => this.clock.now());
    this.forge = options.forge;
    this.tracker = options.tracker;
    this.chat = options.chat;
    this.preview = options.preview;
    this.sandboxes = { ...options.sandboxes };
    this.decide = options.decide ?? { primary: new FakeProvider(), fallback: new FakeProvider() };
    this.judge = options.judge ?? new DecisionJudge(this.decide.primary);
    this.improver = options.improver ?? new RuleImprover();
    this.planner = options.planner;
    this.secrets = new SecretsBroker(this.store, this.clock, options.secretKey);

    this.defs = new DefinitionService(this);
    this.runs = new RunService(this);
    this.gates = new GateService(this);
    this.workflow = new Workflow(this);
    this.stacks = new StackPreviews(this);
    this.automations = new AutomationService(this);
    this.followThrough = new SessionFollowThrough(this);
    this.scoring = new ScoringService(this);
    this.improvement = new ImprovementService(this);
    this.benchmarks = new BenchmarkService(this);
    this.metrics = new MetricsService(this);
    this.planning = new PlanningService(this);
    this.memories = new MemoryService(this);
    this.skills = new SkillService(this);
    this.files = new FileService(this);
    this.tasks = new TaskService(this);
    this.runQuery = new RunQuery(this);
    this.workers = new WorkerRegistry(this);
    this.inbox = new InboxService(this);
    this.mergeGate = new MergeGateService(this, gateMerger);
    this.editor = new DefinitionEditor(this);
    this.definitionChanges = new DefinitionChangeService(this);
    this.factoryMetrics = new FactoryMetricsService(this);
    this.scorers = new ScorerAdmin(this);
    this.benchmarkAdmin = new BenchmarkAdmin(this);
    this.wizard = new FactoryWizard(this);
    this.dedupe = new DedupeService(this);
    this.users = new UserService(this);
    this.teams = new TeamService(this);
    this.accounts = new AccountService(this);
    this.vault = new SecretVault(this);
    this.credentialPool = new CredentialPool(this);
    this.chatgptSignIn = new ChatgptSignIn(this);
    this.githubApp = new GitHubAppService(this);
    this.oauth = new OAuthService(this);
    this.mcp = new McpRegistry(this);
    this.mcpProbe = options.mcpProbe ?? new HttpMcpProbe();
    this.environments = new EnvironmentService(this);
    this.variables = new VariableService(this);
    this.usage = new UsageService(this);
    this.connections = new ConnectionService(this, options.connectionProviders);
    this.identities = new IdentityService(this);
    this.reviews = new ReviewService(this);
    this.webhookSources = new WebhookSourceService(this);
    this.integrations = new IntegrationHub(this, options.adapters);
    if (options.githubActivity) this.githubPoll = new GitHubPoller(this, options.githubActivity, { intervalMs: options.githubPollIntervalMs, lookbackMs: options.githubPollLookbackMs });
    if (options.jiraActivity) this.jiraPoll = new JiraPoller(this, options.jiraActivity, { intervalMs: options.jiraPollIntervalMs, lookbackMs: options.jiraPollLookbackMs, botAccountId: options.jiraBotAccountId, siteUrl: options.jiraSiteUrl });

    // Routing labels on the factory's repositories, PR attribution and Linear session progress.
    this.bus.subscribe("definition.applied", async (e) => {
      if (!e.payload.canaryPercent) await this.integrations.ensureFactoryLabels(e.payload.factory);
    });
    this.bus.subscribe("pull_request.opened", async (e) => this.integrations.onPullRequestOpened(e.payload));
    this.bus.subscribe("work_item.stage_changed", async (e) => {
      const wi = this.workflow.get(e.payload.workItemId);
      if (wi) await this.integrations.onStageChanged(wi, e.payload.to);
    });
    this.bus.subscribe("run.event", async (e) => this.integrations.onRunEvent(e.payload));
    this.notifications = new NotificationService(this);
    this.notifications.subscribe();

    // `provider: factory, event: work_item_stage_changed` automations react to stage changes in their own factory.
    this.bus.subscribe("work_item.stage_changed", async (e) => {
      const { factory, workItemId, from, to } = e.payload;
      const wi = this.workflow.get(workItemId);
      if (!wi || wi.source.automation?.startsWith("stage:")) return;
      await this.automations.handleFactoryEvent(factory, {
        provider: "factory",
        event: "work_item_stage_changed",
        data: { from, to, workItemId, title: `${wi.title} → ${to}`, body: wi.body },
      });
    });

    // A follow-up or subagent that pushes a session's branch after its turn: the pull request opens now. A turn's own run
    // (no parent, not a continuation) opens it in the turn.
    this.bus.subscribe("run.finished", async (e) => {
      const run = this.runs.get(e.payload.runId);
      if (!run?.workItemId || !(run.parentRunId || run.continuationOf) || !((run.result?.pushed as unknown[] | undefined) ?? []).length) return;
      await this.workflow
        .ensureSessionPullRequest(run.workItemId, run)
        .catch((err) => this.audit("kiln", "session_pr.failed", run.workItemId!, { error: err instanceof Error ? err.message : String(err) }));
    });

    if (options.autoScore !== false) {
      this.bus.subscribe("run.finished", async (e) => {
        const run = this.runs.get(e.payload.runId);
        if (run?.kind === "work") await this.scoring.scoreRun(run.id);
      });
    }
  }

  harnessFor(type: HarnessType, agentType: string): HarnessAdapter {
    return this.options.harness ? this.options.harness(type, agentType) : adapterFor(type);
  }

  link(path: string): string {
    return `${(this.options.webUrl ?? this.options.publicUrl ?? "http://localhost:3000").replace(/\/$/, "")}${path}`;
  }

  /** Reseals stored secrets still under KILN_SECRET_KEY_PREVIOUS with KILN_SECRET_KEY; returns how many (0 without a previous key). */
  rotateSecretKey(): number {
    if (!this.options.previousSecretKey) return 0;
    return this.vault.rotate() + this.githubApp.rotate();
  }

  audit(actor: string, action: string, target: string, details?: unknown) {
    const entry: AuditEntry = { id: newId("audit"), at: this.clock.now().toISOString(), actor, action, target, details };
    const team = this.auditTeam(target, details);
    if (team) entry.team = team;
    this.store.put(C.audit, entry);
  }

  /** The team an audit entry belongs to, from its target or details, so team admins see only their team's log. */
  private auditTeam(target: string, details: unknown): string | undefined {
    const d = (details ?? {}) as Record<string, unknown>;
    if (typeof d.team === "string" && d.team.startsWith("team_")) return d.team;
    if (target.startsWith("team_")) return target;
    if (target.startsWith("usr_")) return this.teams.teamsOf(target)[0]?.id;
    const scoped = /^(?:team):(team_[^:]+):/.exec(target);
    if (scoped) return scoped[1];
    const personal = /^personal:([^:]+):/.exec(target);
    if (personal) return this.teams.teamsOf(personal[1]!)[0]?.id;
    try {
      if (this.defs.get(target)) return this.teams.factoryTeam(target);
      const wi = target.startsWith("wi_") ? this.store.get<WorkItem>(C.workItems, target) : undefined;
      if (wi) return this.teams.factoryTeam(wi.factory);
      const run = target.startsWith("run_") ? this.store.get<{ id: string; factory: string; team?: string }>(C.runs, target) : undefined;
      if (run) return run.team ?? this.teams.factoryTeam(run.factory);
      const owned =
        this.store.get<{ id: string; factory?: string; teamId?: string }>(C.gates, target) ??
        this.store.get(C.proposals, target) ??
        this.store.get(C.memories, target) ??
        this.store.get("mcp_servers", target) ??
        this.store.get("environments", target);
      if (owned?.teamId) return owned.teamId;
      if (owned?.factory) return this.teams.factoryTeam(owned.factory);
      const token = target.startsWith("tok_") ? this.store.get<{ id: string; teamId?: string; userId?: string }>("api_tokens", target) : undefined;
      if (token?.teamId) return token.teamId;
      if (token?.userId) return this.teams.teamsOf(token.userId)[0]?.id;
      if (typeof d.factory === "string" && this.defs.get(d.factory)) return this.teams.factoryTeam(d.factory);
    } catch {
      /* attribution is best effort */
    }
    return undefined;
  }

  auditLog(limit = 200, team?: string): AuditEntry[] {
    return this.store
      .list<AuditEntry>(C.audit, (a) => !team || a.team === team)
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, limit);
  }

  logDecision(outcome: DecisionOutcome, state: unknown, refs: { workItemId?: string; runId?: string } = {}): DecisionLog {
    const log: DecisionLog = {
      id: newId("dec"),
      decision: outcome.decision,
      action: outcome.action,
      provider: outcome.provider,
      fellBack: outcome.fellBack,
      answers: outcome.answers,
      state,
      latencyMs: outcome.latencyMs,
      at: this.clock.now().toISOString(),
      ...refs,
    };
    this.store.put(C.decisions, log);
    this.bus.publish("decision.made", { decision: outcome.decision, action: outcome.action, provider: outcome.provider, workItemId: refs.workItemId });
    return log;
  }

  /** Post back where the work started: the Slack thread, the issue or the PR. */
  async notify(wi: WorkItem, text: string, opts: { only?: WorkItem["source"]; question?: GateQuestion } = {}) {
    // Every place the work was reported hears about it (an incident's alert channel and the user's thread).
    const sources = opts.only ? [opts.only] : [wi.source, ...(this.workflow.get(wi.id)?.linkedSources ?? wi.linkedSources ?? [])];
    for (const source of sources) {
      try {
        await this.integrations.notify({ ...wi, source }, text, { question: opts.question });
      } catch (err) {
        this.audit("kiln", "notify.failed", wi.id, { error: err instanceof Error ? err.message : String(err), provider: source.provider });
      }
    }
    if (opts.only) return;
    const fresh = this.workflow.get(wi.id);
    if (fresh) {
      fresh.conversation.push({ at: this.clock.now().toISOString(), from: "foreman", role: "foreman", text });
      this.store.put(C.workItems, fresh);
    }
  }

  /** Kiln's own commits (self-improvement, skills, memories, routers) to a config repo branch. */
  async commitFiles(repo: RepoRef & { ref?: string }, branch: string, files: Record<string, string | null>, message: string) {
    const work = mkdtempSync(join(tmpdir(), "kiln-commit-"));
    const env = { ...process.env, KILN_PUSH_AS: "agent:kiln" };
    const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, stdio: "pipe" }).toString();
    try {
      git("clone", "-q", this.forge.cloneUrl(repo, this.options.forgeToken), ".");
      const base = repo.ref ?? "main";
      const hasBase = git("ls-remote", "origin", `refs/heads/${base}`).trim() !== "";
      if (hasBase) git("checkout", "-q", "-B", branch, `origin/${base}`);
      else git("checkout", "-q", "--orphan", branch);
      for (const [path, content] of Object.entries(files)) {
        if (path.split("/").includes("..")) throw new Error(`refusing to write ${path}`);
        if (content === null) {
          git("rm", "-q", "-f", "--ignore-unmatch", path);
          continue;
        }
        mkdirSync(dirname(join(work, path)), { recursive: true });
        writeFileSync(join(work, path), content);
      }
      git("add", "-A");
      git("-c", "user.name=kiln[bot]", "-c", "user.email=kiln@kiln.local", "commit", "-q", "-m", message);
      git("push", "-q", "-f", "origin", `HEAD:refs/heads/${branch}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  /** Call once at startup: runs the last process left going stop as blocked; their tasks pick up again where they were (`workItems` lists the ones that stopped instead). */
  recoverInterrupted() {
    const runs = this.runs.recoverInterrupted().map((r) => r.id);
    const { resumed, stopped } = this.workflow.recoverInterrupted();
    return { runs, workItems: stopped, resumed };
  }

  /** One pass of timers: gate nudges and expiry, schedules, CI waits, canaries, self-improvement. */
  /** Remove sandboxes a restart or a failed clean-up left behind (containers, work directories). */
  async sweepSandboxes(): Promise<string[]> {
    const removed: string[] = [];
    for (const p of Object.values(this.sandboxes)) {
      try {
        removed.push(...((await p?.sweep?.()) ?? []));
      } catch (err) {
        this.audit("kiln", "sandbox.sweep_failed", p!.name, { error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (removed.length) this.audit("kiln", "sandbox.swept", "sandboxes", { removed });
    return removed;
  }

  async tick(opts: { selfImprovement?: boolean; sweepSandboxes?: boolean } = {}) {
    await this.gates.tick();
    await this.automations.tick();
    if (this.githubPoll) await this.githubPoll.tick().catch((err) => this.audit("kiln", "github_poll.failed", "github", { error: err instanceof Error ? err.message : String(err) }));
    if (this.jiraPoll) await this.jiraPoll.tick().catch((err) => this.audit("kiln", "jira_poll.failed", "jira", { error: err instanceof Error ? err.message : String(err) }));
    this.workers.tick();
    for (const f of this.defs.list()) if (f.migration) await this.editor.completeMigration(f.id).catch(() => false);
    await this.notifications.tick();
    // Reads GitHub for every live session: in the background, so a slow forge does not hold up the rest of the tick.
    void this.followThrough.tick().catch((err) => this.audit("kiln", "session.follow_through_failed", "tick", { error: err instanceof Error ? err.message : String(err) }));
    for (const wi of this.workflow.list()) {
      if (wi.blockedReason === "waiting for CI" && wi.state === "building") await this.workflow.advance(wi.id);
      else if (wi.retryAt && wi.retryAt <= this.clock.now().toISOString() && isActive(wi.state) && wi.state !== "blocked") await this.workflow.advance(wi.id);
      // Not awaited: opening a pull request never holds up the tick for the other items.
      if (this.workflow.sessionPullRequestDue(wi))
        void this.workflow
          .ensureSessionPullRequest(wi.id)
          .catch((err) => this.audit("kiln", "session_pr.failed", wi.id, { error: err instanceof Error ? err.message : String(err) }));
    }
    this.improvement.evaluateCanaries();
    // Self-improvement runs replays for minutes; it starts in the background and never holds up the tick.
    if (opts.selfImprovement) this.improvement.schedule();
    if (opts.sweepSandboxes) await this.sweepSandboxes();
  }
}
