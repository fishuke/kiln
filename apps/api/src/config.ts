import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { GitHubOAuthClient, issueToken, type GitHubOAuth } from "@kiln/auth";
import { AnthropicProvider, FakeProvider, JevProvider, LlmProvider, type DecisionProvider } from "@kiln/decide";
import { loadTree } from "@kiln/definitions";
import { BUILTIN_MCP, DecisionJudge, fakeAgents, FakeJudge, Kiln, sampleTree, type BuiltinMcp, type IntegrationAdapters, type KilnOptions } from "@kiln/engine";
import { studioEngineHooks } from "@kiln/studio";
import { studioFor } from "./routes/studio";
import { configureVoice } from "./routes/voice";
import {
  AzureDevOpsForge,
  BitbucketForge,
  connectionProviders,
  DiscordChat,
  FakeChat,
  FakeForge,
  FakeGateMerger,
  type GateMerger,
  FakePreview,
  FakeTracker,
  GitHubForge,
  GitHubGateMerger,
  type GitHubAppCredentials,
  GitLabForge,
  githubHosts,
  HttpGitHubActivity,
  HttpGitHubAppAuth,
  HttpGitHubManifests,
  HttpJiraActivity,
  HttpJiraCloudApi,
  HttpLinearAgentApi,
  type JiraActivityApi,
  JiraTracker,
  LinearTracker,
  parseSmtpUrl,
  SlackChat,
  SmtpMailer,
  TeamsChat,
  VercelPreview,
  type Forge,
} from "@kiln/integrations";
import { composeProjectOfSelf, DEFAULT_EGRESS, DockerJanitor, DockerSandboxProvider, KubernetesSandboxProvider } from "@kiln/sandbox";
import { FileObjectStore } from "@kiln/store";
import { openRuntimeStore } from "./runtime-store";
import { AnthropicThinker, GptLiveProvider } from "@kiln/voice";
import { diskGuard } from "./janitor";

export type ServerConfig = {
  kiln: Kiln;
  devAuth: boolean;
  port: number;
  publicUrl: string;
  dataDir: string;
  mode: "local" | "connected";
  adminToken?: string;
  /** GitHub login, when GITHUB_CLIENT_ID and GITHUB_CLIENT_SECRET are set. */
  github?: GitHubOAuth;
  /** KILN_OPEN_SIGNUP=1: anyone may sign up and join the default team. */
  openSignup: boolean;
};

/**
 * Builds Kiln from environment variables. Anything not configured falls back to a local
 * stand-in (git-backed forge, in-process tracker and chat, scripted agents), so `pnpm dev`
 * works with no accounts; each real integration switches on when its credentials are set.
 */
/** The server's sandbox backend from KILN_SANDBOX. There is no host backend (ADR-017): `local` and unknown values stop the server at start. */
export function sandboxBackend(value: string | undefined): "docker" | "kubernetes" {
  if (!value || value === "docker") return "docker";
  if (value === "kubernetes") return "kubernetes";
  throw new Error(
    `KILN_SANDBOX=${value} is not a sandbox backend. Kiln runs agents in isolated sandboxes only: set KILN_SANDBOX=docker (the default, needs Docker running on this host) or KILN_SANDBOX=kubernetes.`,
  );
}

/**
 * Where sandboxes reach this API. KILN_SANDBOX_URL when set; else the public URL, except that a localhost
 * URL means the API itself inside a Docker sandbox, so there it becomes host.docker.internal (the Docker host).
 */
export function sandboxUrl(env: { KILN_SANDBOX_URL?: string }, publicUrl: string, backend: "docker" | "kubernetes"): string {
  if (env.KILN_SANDBOX_URL) return env.KILN_SANDBOX_URL;
  const url = new URL(publicUrl);
  if (backend !== "docker" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return publicUrl;
  url.hostname = "host.docker.internal";
  return url.toString().replace(/\/$/, "");
}

export function kilnFromEnv(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const allowUnsignedWebhooks = env.KILN_ALLOW_UNSIGNED_WEBHOOKS === "1";
  if (allowUnsignedWebhooks && env.NODE_ENV === "production") {
    throw new Error("KILN_ALLOW_UNSIGNED_WEBHOOKS=1 is for local development and is refused when NODE_ENV=production: set each provider's webhook secret instead.");
  }
  const dataDir = resolve(env.KILN_DATA_DIR ?? ".data");
  mkdirSync(dataDir, { recursive: true });
  const port = Number(env.PORT ?? 4000);
  const publicUrl = env.KILN_PUBLIC_URL ?? `http://localhost:${port}`;

  // GitHub: github.com by default; GITHUB_URL (and GITHUB_API_URL, default <GITHUB_URL>/api/v3) for a GitHub Enterprise Server.
  const gh = githubHosts({ web: env.GITHUB_URL || undefined, api: env.GITHUB_API_URL || undefined });
  const ghHosts = { baseUrl: gh.api, webUrl: gh.web };
  // A GitHub App (installation tokens minted per call) or a plain token; otherwise the local git-backed forge.
  const privateKey = env.GITHUB_APP_PRIVATE_KEY?.includes("BEGIN") ? env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n") : env.GITHUB_APP_PRIVATE_KEY ? Buffer.from(env.GITHUB_APP_PRIVATE_KEY, "base64").toString("utf8") : undefined;
  const appAuth = env.GITHUB_APP_ID && privateKey ? new HttpGitHubAppAuth({ appId: env.GITHUB_APP_ID, privateKey, installationId: env.GITHUB_APP_INSTALLATION_ID, baseUrl: gh.api }) : undefined;
  let forgeImpl: Forge = appAuth ? appForge(() => [appAuth], ghHosts) : env.GITHUB_TOKEN ? new GitHubForge({ token: env.GITHUB_TOKEN, ...ghHosts }) : new FakeForge(join(dataDir, "forge"), ["main"], true);
  // Delegates to the current forge, so a GitHub App created from the web app takes over without a restart.
  const forge = new Proxy({} as Forge, {
    get: (_t, prop) => {
      const value = (forgeImpl as unknown as Record<PropertyKey, unknown>)[prop];
      return typeof value === "function" ? value.bind(forgeImpl) : value;
    },
    getPrototypeOf: () => Object.getPrototypeOf(forgeImpl),
  });
  const githubConfig = { appSlug: env.GITHUB_APP_SLUG, appOwner: env.GITHUB_APP_OWNER, appId: env.GITHUB_APP_ID, privateKey, clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, webUrl: gh.web, apiUrl: gh.api };
  const tracker = env.LINEAR_API_KEY && env.LINEAR_TEAM_ID
    ? new LinearTracker({ apiKey: env.LINEAR_API_KEY, teamId: env.LINEAR_TEAM_ID })
    : env.JIRA_BASE_URL && env.JIRA_API_TOKEN
      ? new JiraTracker({ baseUrl: env.JIRA_BASE_URL, email: env.JIRA_EMAIL || undefined, apiToken: env.JIRA_API_TOKEN, projectKey: env.JIRA_PROJECT_KEY ?? "KIL", browseBaseUrl: env.JIRA_BROWSE_BASE_URL })
      : new FakeTracker("linear");
  const chat = env.SLACK_BOT_TOKEN ? new SlackChat({ botToken: env.SLACK_BOT_TOKEN }) : new FakeChat();

  // Decisions: Jev when it has a key (api.typesafe.ai unless JEV_API_URL says otherwise), then an LLM:
  // the gateway if one is set, else Claude with the ANTHROPIC_API_KEY agents use; built-in rules only without either.
  const model = env.KILN_DECISION_MODEL || "claude-haiku-5-5";
  const llm: DecisionProvider | undefined = env.LLM_GATEWAY_URL
    ? new LlmProvider({ baseUrl: env.LLM_GATEWAY_URL, apiKey: env.LLM_GATEWAY_KEY ?? "", model })
    : env.ANTHROPIC_API_KEY
      ? new AnthropicProvider({ apiKey: env.ANTHROPIC_API_KEY, model })
      : undefined;
  const primary: DecisionProvider = env.JEV_API_KEY ? new JevProvider({ baseUrl: env.JEV_API_URL || undefined, apiKey: env.JEV_API_KEY }) : (llm ?? new FakeProvider());
  const decide = { primary, fallback: llm ?? new FakeProvider() };

  // ADR-014: the merge gate merges with a credential of its own, never the forge's app token or a sandbox token.
  // Local mode merges on the git-backed forge. Without a gate credential there is no gate merger: every pull request goes to a person.
  const gateMerger: GateMerger | undefined = env.KILN_MERGE_GATE_TOKEN ? new GitHubGateMerger({ token: env.KILN_MERGE_GATE_TOKEN, identity: "kiln-merge-gate", baseUrl: gh.api }) : forgeImpl instanceof FakeForge ? new FakeGateMerger(forgeImpl) : undefined;

  const realAgents = env.KILN_AGENTS === "real";
  // A made-up preview URL only makes sense next to fake agents; with real agents, no provider means no preview.
  const preview = env.VERCEL_TOKEN && env.VERCEL_PROJECT ? new VercelPreview({ token: env.VERCEL_TOKEN, project: env.VERCEL_PROJECT, teamId: env.VERCEL_TEAM_ID }) : realAgents ? undefined : new FakePreview();
  const backend = sandboxBackend(env.KILN_SANDBOX);
  // The data volume sits on the Docker host's disk, so its free space is the guard's measure.
  let kilnRef: Kiln | undefined;
  const guard = diskGuard(() => kilnRef!, dataDir);
  // GitHub polling (ADR-023): on a deployment that cannot receive inbound webhooks, read activity by
  // polling the GitHub App's installations. Reuses the same app auth(s) the forge uses; off by default.
  let appAuths: { slug: string; auth: HttpGitHubAppAuth }[] = [];
  const githubActivity =
    env.KILN_GITHUB_POLL === "1" ? new HttpGitHubActivity({ apps: () => [...(appAuth ? [appAuth] : []), ...appAuths.map((a) => a.auth)], baseUrl: gh.api }) : undefined;
  const options: KilnOptions = {
    forge,
    tracker,
    chat,
    preview,
    store: openRuntimeStore(dataDir, env),
    objects: new FileObjectStore(join(dataDir, "objects")),
    decide,
    gateMerger,
    judge: realAgents ? new DecisionJudge(primary, llm ? new DecisionJudge(llm) : undefined) : new FakeJudge(({ run }) => (run.status === "succeeded" ? "meets" : "misses")),
    harness: realAgents ? undefined : fakeAgents(),
    sandboxes: {
      ...(backend === "docker" ? { docker: new DockerSandboxProvider(undefined, { egress: { network: env.KILN_EGRESS_NETWORK || DEFAULT_EGRESS.network, proxy: env.KILN_EGRESS_PROXY || DEFAULT_EGRESS.proxy }, previewNetwork: env.KILN_PREVIEW_NETWORK || undefined, diskGuard: guard }) } : {}),
      ...(backend === "kubernetes" ? { kubernetes: new KubernetesSandboxProvider(undefined, env.KILN_SANDBOX_NAMESPACE) } : {}),
    },
    defaultBackend: backend,
    ...(backend === "docker" ? { janitor: new DockerJanitor(undefined, { project: () => composeProjectOfSelf() }) } : {}),
    // Computer use: the sandbox image has the browser MCP server installed.
    browserMcp: { command: "playwright-mcp" },
    ...(env.KILN_COMPUTER_USE === "0" ? { browserMcp: false as const } : {}),
    publicUrl,
    sandboxUrl: sandboxUrl(env, publicUrl, backend),
    allowUnsignedWebhooks,
    webUrl: env.KILN_WEB_URL ?? "http://localhost:3000",
    admins: parseAdmins(env),
    secretKey: env.KILN_SECRET_KEY,
    previousSecretKey: env.KILN_SECRET_KEY_PREVIOUS || undefined,
    storageRoot: join(dataDir, "storage"),
    mailer: env.KILN_SMTP_URL ? new SmtpMailer(parseSmtpUrl(env.KILN_SMTP_URL, env.KILN_MAIL_FROM)) : undefined,
    defaultImage: env.KILN_RUNNER_IMAGE || undefined,
    // Run limits: how many local runs go at once, and when a run is stopped for time.
    maxConcurrentRuns: positiveInt(env.KILN_MAX_CONCURRENT_RUNS),
    runStallMinutes: positiveInt(env.KILN_RUN_STALL_MINUTES),
    maxRunMinutes: positiveInt(env.KILN_MAX_RUN_MINUTES),
    questionWaitMinutes: questionWaitMinutes(env.KILN_QUESTION_WAIT_MINUTES),
    defaultMcps: defaultMcps(env.KILN_DEFAULT_MCPS),
    restartResumes: restartResumes(env.KILN_RESTART_RESUMES),
    ownerEmail: env.KILN_OWNER_EMAIL || undefined,
    serverAdmins: (env.KILN_ADMIN_EMAILS ?? "").split(",").map((e) => e.trim()).filter(Boolean),
    forgeToken: env.GITHUB_TOKEN,
    githubUrl: gh.web,
    githubApiUrl: gh.api,
    githubManifests: new HttpGitHubManifests({ apiUrl: gh.api }),
    connectionProviders: connectionProviders({
      github: githubConfig,
      slack: { clientId: env.SLACK_CLIENT_ID, clientSecret: env.SLACK_CLIENT_SECRET },
      linear: { clientId: env.LINEAR_CLIENT_ID, clientSecret: env.LINEAR_CLIENT_SECRET },
      jira: { clientId: env.JIRA_CLIENT_ID, clientSecret: env.JIRA_CLIENT_SECRET },
      discord: { applicationId: env.DISCORD_APPLICATION_ID },
    }),
    adapters: adaptersFromEnv(env),
    githubActivity,
    githubPollIntervalMs: positiveInt(env.KILN_GITHUB_POLL_INTERVAL_MS),
    githubPollLookbackMs: positiveInt(env.KILN_GITHUB_POLL_LOOKBACK_MS),
    // Jira polling, for the same deployments: off by default, over the Jira credentials Kiln already has.
    jiraActivity:
      env.KILN_JIRA_POLL === "1"
        ? () => {
            const conn = kilnRef?.connections.get("jira");
            return jiraActivityFromEnv(env, conn?.status === "connected" ? { cloudId: conn.installation.cloudId, accessToken: kilnRef!.connections.credentials("jira").accessToken } : undefined);
          }
        : undefined,
    jiraPollIntervalMs: positiveInt(env.KILN_JIRA_POLL_INTERVAL_MS),
    jiraPollLookbackMs: positiveInt(env.KILN_JIRA_POLL_LOOKBACK_MS),
    jiraSiteUrl: env.JIRA_BROWSE_BASE_URL,
    jiraBotAccountId: () => env.JIRA_BOT_ACCOUNT_ID ?? kilnRef?.secrets.getSecret("JIRA_BOT_ACCOUNT_ID") ?? (kilnRef?.connections.get("jira")?.installation.botAccountId as string | undefined),
    onGitHubApp: (app) => useGitHubApp(app),
    onGitHubAppRemoved: (slug) => dropGitHubApp(slug),
    // Studio App runs (ADR-012): their agents and workspaces come from the Studio built for this Kiln (KILN_STUDIO=1).
    ...studioEngineHooks(() => studioFor(kiln)),
  };
  const kiln = new Kiln(options);
  // Talk to Studio (ADR-013): GPT-Live with the team's or the server's OpenAI key (looked up per session).
  configureVoice(kiln, { provider: new GptLiveProvider(), thinker: voiceThinker(env) });
  kilnRef = kiln;

  /** Kiln's own GitHub App (created from the web app) when the environment configures none. */
  function useGitHubApp(app: GitHubAppCredentials) {
    if (env.GITHUB_APP_ID || env.GITHUB_TOKEN) return;
    // Every app created here: the new one joins the ones already connected.
    const auths = new Map(appAuths.map((a) => [a.slug, a]));
    for (const c of kiln.githubApp.allCredentials()) if (!auths.has(c.slug)) auths.set(c.slug, { slug: c.slug, auth: new HttpGitHubAppAuth({ appId: c.appId, privateKey: c.privateKey, installationId: c.installationId, baseUrl: gh.api }) });
    if (!auths.has(app.slug)) auths.set(app.slug, { slug: app.slug, auth: new HttpGitHubAppAuth({ appId: app.appId, privateKey: app.privateKey, baseUrl: gh.api }) });
    appAuths = [...auths.values()];
    forgeImpl = appForge(() => appAuths.map((a) => a.auth), ghHosts);
    if (!githubConfig.appId) Object.assign(githubConfig, { appSlug: app.slug, appOwner: app.owner, appId: app.appId, privateKey: app.privateKey });
  }
  /** A removed app: the forge stops using it, and the connection moves to the next app (or none). */
  function dropGitHubApp(slug: string) {
    if (env.GITHUB_APP_ID || env.GITHUB_TOKEN) return;
    // The forge reads appAuths on every call.
    appAuths = appAuths.filter((a) => a.slug !== slug);
    if (githubConfig.appSlug !== slug) return;
    const next = kiln.githubApp.credentials();
    Object.assign(githubConfig, next ? { appSlug: next.slug, appOwner: next.owner, appId: next.appId, privateKey: next.privateKey } : { appSlug: undefined, appOwner: undefined, appId: undefined, privateKey: undefined });
  }
  const ownApp = kiln.githubApp.credentials();
  if (ownApp) useGitHubApp(ownApp);

  let adminToken: string | undefined;
  const tokenFile = join(dataDir, "admin-token");
  if (kiln.store.list("api_tokens").length === 0) {
    adminToken = issueToken(kiln.store, { name: "bootstrap admin", subject: env.KILN_ADMIN ?? "admin@kiln.local", grants: [{ scope: "admin", factory: "*" }] }).token;
    writeFileSync(tokenFile, `${adminToken}\n`, { mode: 0o600 });
  } else if (existsSync(tokenFile)) {
    adminToken = readFileSync(tokenFile, "utf8").trim();
  }

  // Factories created before teams existed move into the default team.
  kiln.teams.ensureDefaultTeam();
  const github = env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET ? new GitHubOAuthClient({ clientId: env.GITHUB_CLIENT_ID, clientSecret: env.GITHUB_CLIENT_SECRET, baseUrl: env.GITHUB_OAUTH_URL || gh.web, apiUrl: gh.api }) : undefined;

  return { kiln, devAuth: env.KILN_DEV_AUTH === "1", port, publicUrl, dataDir, mode: env.GITHUB_TOKEN || appAuth || ownApp ? "connected" : "local", adminToken, github, openSignup: env.KILN_OPEN_SIGNUP === "1" };
}

/**
 * Adapters for providers configured by environment variables. Providers connected later through
 * the API are picked up from their stored credentials without a restart.
 */
/**
 * The conductor's decision model (ADR-013): Claude through the team's Anthropic key, else the server's
 * ANTHROPIC_API_KEY. It uses the Messages API, so LLM_GATEWAY_URL (an OpenAI-compatible gateway) can't serve it.
 */
export function voiceThinker(env: NodeJS.ProcessEnv): (teamKey: string | undefined) => AnthropicThinker | undefined {
  const model = env.KILN_DECISION_MODEL || "claude-haiku-5-5";
  return (teamKey) => {
    const apiKey = teamKey ?? env.ANTHROPIC_API_KEY;
    return apiKey ? new AnthropicThinker({ apiKey, model }) : undefined;
  };
}

export function adaptersFromEnv(env: NodeJS.ProcessEnv): IntegrationAdapters {
  const adapters: IntegrationAdapters = { chats: {}, forges: {} };
  if (env.GITLAB_TOKEN) adapters.forges!.gitlab = new GitLabForge({ token: env.GITLAB_TOKEN, baseUrl: env.GITLAB_BASE_URL });
  if (env.AZURE_DEVOPS_ORG && env.AZURE_DEVOPS_TOKEN) adapters.forges!.azure_devops = new AzureDevOpsForge({ organization: env.AZURE_DEVOPS_ORG, token: env.AZURE_DEVOPS_TOKEN });
  if (env.BITBUCKET_TOKEN) adapters.forges!.bitbucket = new BitbucketForge({ token: env.BITBUCKET_TOKEN, username: env.BITBUCKET_USERNAME });
  if (env.TEAMS_APP_ID && env.TEAMS_APP_PASSWORD) adapters.chats!.teams = new TeamsChat({ appId: env.TEAMS_APP_ID, appPassword: env.TEAMS_APP_PASSWORD, tenantId: env.TEAMS_TENANT_ID });
  if (env.DISCORD_BOT_TOKEN) adapters.chats!.discord = new DiscordChat({ botToken: env.DISCORD_BOT_TOKEN, applicationId: env.DISCORD_APPLICATION_ID });
  if (env.LINEAR_ACCESS_TOKEN) adapters.linearAgent = new HttpLinearAgentApi({ token: env.LINEAR_ACCESS_TOKEN });
  if (env.JIRA_CLOUD_ID && env.JIRA_ACCESS_TOKEN) adapters.jira = new HttpJiraCloudApi({ cloudId: env.JIRA_CLOUD_ID, accessToken: env.JIRA_ACCESS_TOKEN });
  return adapters;
}

/** KILN_ADMINS is a comma-separated list. The `admins=` entry of the retired KILN_ROLES still works so older deployments keep their admins. */
export function parseAdmins(env: Record<string, string | undefined>): string[] {
  const legacy = /(?:^|;)\s*admins=([^;]*)/.exec(env.KILN_ROLES ?? "")?.[1];
  const spec = env.KILN_ADMINS ?? legacy ?? "admin@kiln.local";
  return spec.split(",").map((u) => u.trim()).filter(Boolean);
}

/**
 * Local demo data: two factories on git-backed repos, a project, and work in every stage, so the
 * dashboard, inbox and PO workspace have something to show on first start.
 */
export async function seedDemo(kiln: Kiln, root: string) {
  if (kiln.defs.list().length > 0 || !(kiln.forge instanceof FakeForge)) return false;
  const forge = kiln.forge;
  const shopFiles = {
    "README.md": "# Shop\n\nThe storefront.\n",
    "package.json": '{ "name": "shop", "private": true }\n',
    "src/cart.ts": "export function total(items: { price: number }[]) {\n  return items.reduce((s, i) => s + i.price, 0);\n}\n",
  };
  forge.createRepo({ owner: "demo", name: "shop" }, shopFiles);
  forge.createRepo({ owner: "demo", name: "api" }, { "README.md": "# API\n", "package.json": '{ "name": "api" }\n' });
  const selfDir = join(root, "factories/templates/sdlc");
  const shopTree = existsSync(join(selfDir, "factory.yaml"))
    ? Object.fromEntries(Object.entries(loadTree(selfDir)).map(([k, v]) => [k, v.replace(/owner: acme, name: web-app/g, "owner: demo, name: shop").replace(/^name: .+$/m, "name: Shop").replace(/^alias: .+$/m, "alias: shop")]))
    : sampleTree({}, "Shop", "shop", "demo/shop");
  forge.createRepo({ owner: "demo", name: "shop-config" }, shopTree);
  await kiln.defs.connectRepo({ owner: "demo", name: "shop-config" }, "demo");
  kiln.defs.apply(sampleTree({ "agents/planner/agent.md": "---\nagentType: PLAN\n---\nPlan roadmaps from PRDs.\n" }, "API", "api", "demo/api"), { author: "demo" });
  const shop = kiln.defs.list().find((f) => f.alias === "shop")?.id ?? "shop";
  const project = kiln.planning.createProject({ name: "Customer portal", owner: "po@kiln.local", factories: [shop, "api"] });

  const send = (factory: string, title: string, body: string, requester = "po@kiln.local") =>
    kiln.workflow.create({ factory, title, body, source: { provider: "kiln" }, requester, projectId: project.id });

  const merged = await send(shop, "Fix typo in checkout button", "The button says 'Chekout'.");
  await kiln.workflow.advance(merged.id);
  const m = kiln.workflow.get(merged.id)!;
  if (m.pr) await forge.merge({ owner: "demo", name: "shop" }, m.pr.number, "lead@kiln.local").then(() => kiln.workflow.onPullRequestMerged(m.pr!.repo, m.pr!.number, "lead@kiln.local"));

  const spec = await send(shop, "Saved carts", "Shoppers can save a cart and come back to it.\n- A signed-in shopper can save the current cart\n- Saved carts appear on the account page\n- A saved cart can be restored with one click");
  await kiln.workflow.advance(spec.id);

  const previewItem = await send(shop, "Show delivery estimate", "- The product page shows an estimated delivery date\n- The estimate uses the shopper's postcode");
  await kiln.workflow.advance(previewItem.id);
  const specGate = kiln.gates.list({ workItemId: previewItem.id, state: "open" }).find((g) => g.kind === "spec");
  if (specGate) {
    await kiln.gates.decide(specGate.id, { decision: "approve", by: "po@kiln.local", via: "web", override: true });
    await kiln.workflow.advance(previewItem.id);
  }

  const handed = await send("api", "Fix rate limit header", "Return Retry-After on 429 responses.", "lead@kiln.local");
  await kiln.workflow.advance(handed.id);

  await kiln.planning.plan(project.id, {
    goal: "Self-serve returns",
    prd: "## Returns\n### Start a return from the order page\n  - AC: a Return button appears on delivered orders\n### Print a return label\n### Refund on receipt\n  - AC: the refund is issued when the parcel is scanned\n",
    by: "po@kiln.local",
  });
  kiln.memories.propose(shop, { title: "Prices are integers in cents", body: "Never use floats for money; format at the edge.", author: "lead@kiln.local" });
  kiln.skills.publish(shop, Object.keys(kiln.defs.current(shop).parsed.skills)[0] ?? "house-style", "platform@kiln.local");
  return true;
}

/**
 * A GitHub App forge across accounts and organizations: each repository's calls use the app
 * installed on its owner (several apps can be connected, one per account), and sandboxes get a
 * token scoped to the one repository they clone.
 */
function appForge(apps: () => HttpGitHubAppAuth[], hosts: { baseUrl: string; webUrl: string }): Forge {
  const forOwner = async (owner: string) => {
    for (const a of apps()) if (await a.installedOn(owner)) return a;
    return apps()[0]!;
  };
  return new GitHubForge({
    ...hosts,
    token: async (path) => {
      const owner = /^\/repos\/([^/]+)\//.exec(path)?.[1];
      return owner ? (await forOwner(owner)).tokenForOwner(owner) : apps()[0]!.installationToken();
    },
    sandboxToken: async (repo) => (await forOwner(repo.owner)).repoToken(repo.owner, repo.name),
    readToken: async (owner, repos) => (await forOwner(owner)).readToken(owner, repos),
    repositories: async () => (await Promise.all(apps().map((a) => a.repositories()))).flat(),
  });
}

/** KILN_DEFAULT_MCPS: built-in MCP servers every agent gets once their credentials exist, such as `grafana`. An unknown name stops startup. */
export function defaultMcps(value: string | undefined): BuiltinMcp[] | undefined {
  const names = (value ?? "").split(",").map((n) => n.trim()).filter(Boolean);
  if (!names.length) return undefined;
  const parsed = z.array(z.enum(BUILTIN_MCP)).safeParse(names);
  if (!parsed.success) throw new Error(`KILN_DEFAULT_MCPS lists built-in MCP servers, separated by commas: ${BUILTIN_MCP.join(", ")} (got "${value}")`);
  return [...new Set(parsed.data)];
}

/** KILN_QUESTION_WAIT_MINUTES: a whole number of minutes above zero; unset or empty keeps the engine's default (60). */
export function questionWaitMinutes(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = z.string().regex(/^[1-9]\d*$/).transform(Number).safeParse(value);
  if (!parsed.success) throw new Error(`KILN_QUESTION_WAIT_MINUTES must be a whole number of minutes, 1 or more (got "${value}")`);
  return parsed.data;
}

/** KILN_RESTART_RESUMES: a whole number, 0 or more; unset or empty keeps the default. Anything else stops startup. */
export function restartResumes(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = z.string().regex(/^\d+$/).transform(Number).safeParse(value);
  if (!parsed.success) throw new Error(`KILN_RESTART_RESUMES must be a whole number, 0 or more (got "${value}")`);
  return parsed.data;
}

/** A whole number above zero from an environment variable, else undefined (the engine's default). */
/**
 * Where the Jira poller reads from. In order: the site with an API token (`JIRA_BASE_URL`,
 * `JIRA_API_TOKEN`, and `JIRA_EMAIL` for a person's token), the gateway with an access token
 * (`JIRA_CLOUD_ID`, `JIRA_ACCESS_TOKEN`), then the Jira connection. `KILN_JIRA_POLL_PROJECTS`
 * narrows the poll to those project keys.
 */
export function jiraActivityFromEnv(env: NodeJS.ProcessEnv, connection?: { cloudId?: unknown; accessToken?: string }, doFetch?: typeof fetch): JiraActivityApi | undefined {
  const projects = (env.KILN_JIRA_POLL_PROJECTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const gateway = (cloudId: string) => `https://api.atlassian.com/ex/jira/${cloudId}`;
  if (env.JIRA_BASE_URL && env.JIRA_API_TOKEN) {
    const authorization = env.JIRA_EMAIL ? `Basic ${Buffer.from(`${env.JIRA_EMAIL}:${env.JIRA_API_TOKEN}`).toString("base64")}` : `Bearer ${env.JIRA_API_TOKEN}`;
    return new HttpJiraActivity({ baseUrl: env.JIRA_BASE_URL, authorization, projects, fetch: doFetch });
  }
  if (env.JIRA_CLOUD_ID && env.JIRA_ACCESS_TOKEN) return new HttpJiraActivity({ baseUrl: gateway(env.JIRA_CLOUD_ID), authorization: `Bearer ${env.JIRA_ACCESS_TOKEN}`, projects, fetch: doFetch });
  if (connection?.cloudId && connection.accessToken) return new HttpJiraActivity({ baseUrl: gateway(String(connection.cloudId)), authorization: `Bearer ${connection.accessToken}`, projects, fetch: doFetch });
  return undefined;
}

function positiveInt(value: string | undefined): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}
