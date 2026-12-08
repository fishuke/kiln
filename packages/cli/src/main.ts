import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { diffTrees, formatDiff, formatErrors, importV1alpha1, loadTree, validateTree, writeTree } from "@kiln/definitions";
import { jsonSchemaFor, type FileKind } from "@kiln/schema";
import { KilnApiError, KilnClient } from "@kiln/sdk-ts";
import { ARCHITECT_FILES, ARCHITECT_MD, installArchitect, parseAgents } from "./architect";
import { backtestSuite, GhPullRequestSource, type PullRequestSource } from "./backtest";
import { formatProfile, scanRepo } from "./scan";
import { KilnWorker, parseDuration, readConfigFile, WorkerConfig } from "./worker";

export { KilnWorker, WorkerConfig, parseDuration, readConfigFile } from "./worker";
export { ARCHITECT_MD, installArchitect, detectAgents } from "./architect";
export { backtestSuite, FakePullRequestSource, GhPullRequestSource, type PullRequest, type PullRequestSource } from "./backtest";
export { scanRepo, type RepoProfile } from "./scan";

export type CliIO = { out: (s: string) => void; err: (s: string) => void; cwd: string; env: NodeJS.ProcessEnv; client?: KilnClient; prs?: PullRequestSource };

const TEMPLATES = fileURLToPath(new URL("../../../factories/templates/", import.meta.url));

export const HELP = `kiln — self-hostable software factories

Factory Architect (your favorite coding agent writes your factory)
  kiln architect [dir] [--agent claude,cursor,copilot,all] [--force] [--print]   Install the instructions (.kiln/architect.md + agent wrappers)
  kiln scan [dir] [--json]                                            Profile a repo: stack, commands, CI, MCP servers to connect
  kiln bench from-prs --repo owner/name [--limit 20] [--dir kiln]     Backtest suite from recent merged pull requests

Definitions (local)
  kiln init [dir] [--template sdlc|single-repo|po-feature|incident|linear-session|cve] Scaffold a definition tree
  kiln validate [path]                                                Schema and reference checks; exit 1 on errors
  kiln diff [path] [--against applied|<path>] [--factory <id>]        What an apply would change
  kiln import <src> [out]                                             Convert a v1alpha1 tree to kiln/v1
  kiln schema <kind>                                                  JSON Schema for a file kind

Factory (needs KILN_URL and KILN_TOKEN)
  kiln apply [path] [--dry-run] [--canary 10%] [--factory <id>]       Apply atomically, or as a canary
  kiln connect <owner/repo> [--dir <path>] [--ref main]               Store a factory in a GitHub config repo
  kiln factories                                                      List factories
  kiln send "<task>" --factory <id> [--body <text>]                   Create a work item
  kiln pull <task>                                                    Take a task to a local worktree
  kiln handback <task> [message]                                      Return it to the factory
  kiln dispatch "<prompt>" --factory <id> [--ticket linear:ENG-1] [--mode plan|orchestrate]   Send a prompt to the foreman
  kiln tasks --factory <id> [--stage IMPLEMENT] [--q <text>]          List tasks
  kiln tasks get|cancel|outputs <task> --factory <id>                 One task: details, cancel it, its outputs
  kiln runs [--factory <id>] [--state FAILED] [--source SLACK] [--mine]   List runs
  kiln runs get|timeline|transcript <run>                             One run
  kiln runs followup <run> <message> | interrupt <run> | cancel <run>   Talk to or stop a run
  kiln upload <file...> [--factory <id>]                              Upload attachments; prints their keys
  kiln create-factory --name <n> --repo owner/name [--repo …] [--advanced] [--slack] [--tracker linear|jira] [--preset quality|efficient] [--dry-run]
  kiln files validate [path]                                          Validate a tree with the server's parser (no token needed)
kiln stack up <factory> [--branch <b>] [--changed owner/name]       Boot the factory's stack: one preview URL per service
kiln stack ls <factory> | logs <stack> <service> | down <stack>     Stack previews
  kiln inbox [--all]                                                  Decisions waiting on you
  kiln decide <gate> approve|reject|answer [text]                     Decide a gate
  kiln replay <run> [--with <sha>]                                    Replay a run, optionally under another definition
  kiln steer <run> <message>                                          Steer a running agent
  kiln bench run <suite> --factory <id>                               Run a benchmark suite
  kiln metrics --factory <id> [--since <iso>]                         Factory metrics
  kiln token create --name <n> --subject <email> --grants read:*,send:webapp

Self-hosted worker (connects out to KILN_URL with a token that has the worker scope)
  kiln worker --worker-id <id> [--api-key <key>] [--backend docker|kubernetes]
              [--max-concurrent-tasks N] [--one-shot] [--idle-on-complete 45m]
              [-v HOST:CONTAINER[:ro]]… [-e KEY[=VALUE]]… [--config-file worker.yaml]
              [--no-cleanup] [--metrics-port 9464] [--log-level info]
`;

function config(io: CliIO): { url: string; token?: string } {
  const file = join(homedir(), ".kiln", "config.json");
  const saved = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { url?: string; token?: string }) : {};
  return { url: io.env.KILN_URL ?? saved.url ?? "http://localhost:4000", token: io.env.KILN_TOKEN ?? saved.token };
}

function client(io: CliIO) {
  if (io.client) return io.client;
  const c = config(io);
  return new KilnClient({ baseUrl: c.url, token: c.token });
}

const table = (rows: string[][]) => {
  const widths = rows[0]?.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length))) ?? [];
  return rows.map((r) => r.map((c, i) => c.padEnd(widths[i]!)).join("  ").trimEnd()).join("\n");
};

export async function runCli(argv: string[], io: CliIO): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    strict: false,
    options: {
      template: { type: "string" },
      against: { type: "string" },
      factory: { type: "string" },
      "dry-run": { type: "boolean" },
      advanced: { type: "boolean" },
      canary: { type: "string" },
      body: { type: "string" },
      "work-item": { type: "string" },
      all: { type: "boolean" },
      with: { type: "string" },
      since: { type: "string" },
      dir: { type: "string" },
      ref: { type: "string" },
      name: { type: "string" },
      subject: { type: "string" },
      grants: { type: "string" },
      json: { type: "boolean" },
      branch: { type: "string" },
      changed: { type: "string", multiple: true },
      state: { type: "string" },
      source: { type: "string" },
      stage: { type: "string" },
      q: { type: "string" },
      mine: { type: "boolean" },
      ticket: { type: "string" },
      mode: { type: "string" },
      repo: { type: "string", multiple: true },
      slack: { type: "boolean" },
      tracker: { type: "string" },
      preset: { type: "string" },
      "worker-id": { type: "string" },
      "api-key": { type: "string" },
      backend: { type: "string" },
      "max-concurrent-tasks": { type: "string" },
      "one-shot": { type: "boolean" },
      "idle-on-complete": { type: "string" },
      volumes: { type: "string", multiple: true, short: "v" },
      env: { type: "string", multiple: true, short: "e" },
      "config-file": { type: "string" },
      "no-cleanup": { type: "boolean" },
      "metrics-port": { type: "string" },
      "log-level": { type: "string" },
      url: { type: "string" },
      agent: { type: "string" },
      force: { type: "boolean" },
      print: { type: "boolean" },
      limit: { type: "string" },
      out: { type: "string" },
    },
  });
  const str = (k: string) => values[k] as string | undefined;
  const path = (p?: string) => resolve(io.cwd, p ?? ".");
  try {
    switch (cmd) {
      case undefined:
      case "help":
      case "--help":
        io.out(HELP);
        return 0;
      case "init": {
        const template = str("template") ?? "sdlc";
        const src = join(TEMPLATES, template);
        if (!existsSync(src)) {
          io.err(`unknown template ${template}`);
          return 1;
        }
        const dest = path(positionals[0]);
        if (existsSync(join(dest, "factory.yaml"))) {
          io.err(`${dest}/factory.yaml already exists`);
          return 1;
        }
        mkdirSync(dest, { recursive: true });
        writeTree(dest, loadTree(src));
        io.out(`Created a ${template} factory in ${dest}. Edit factory.yaml, then run kiln validate.`);
        return 0;
      }
      case "validate": {
        const result = validateTree(loadTree(path(positionals[0])));
        for (const w of result.warnings) io.err(`warning ${w.file}:${w.line}: ${w.message}`);
        if (!result.ok) {
          io.err(formatErrors(result.errors));
          return 1;
        }
        io.out(`ok ${result.resolved.factory.name} (${result.resolved.sha.slice(0, 12)}): ${Object.keys(result.resolved.agents).length} agents, ${Object.keys(result.resolved.automations).length} automations`);
        return 0;
      }
      case "diff": {
        const tree = loadTree(path(positionals[0]));
        if (str("against") && str("against") !== "applied") {
          io.out(formatDiff(diffTrees(loadTree(path(str("against"))), tree)));
          return 0;
        }
        const factory = str("factory") ?? validateTree(tree).parsed.factory?.alias;
        if (!factory) throw new Error("pass --factory or --against");
        const d = await client(io).diff(factory, tree);
        io.out(formatDiff(d));
        return 0;
      }
      case "import": {
        const src = positionals[0];
        if (!src) throw new Error("usage: kiln import <src> [out]");
        const { tree, warnings } = importV1alpha1(loadTree(path(src)));
        const out = path(positionals[1] ?? `${src.replace(/\/$/, "")}-kiln`);
        writeTree(out, tree);
        for (const w of warnings) io.err(`warning ${w}`);
        const result = validateTree(tree);
        io.out(result.ok ? `Imported to ${out}; it validates.` : `Imported to ${out} with errors:\n${formatErrors(result.errors)}`);
        return result.ok ? 0 : 1;
      }
      case "schema":
        io.out(JSON.stringify(jsonSchemaFor((positionals[0] ?? "factory") as FileKind), null, 2));
        return 0;
      case "apply": {
        const tree = loadTree(path(positionals[0]));
        const local = validateTree(tree);
        if (!local.ok) {
          io.err(formatErrors(local.errors));
          return 1;
        }
        const canary = str("canary") ? Number(str("canary")!.replace("%", "")) : undefined;
        const r = await client(io).apply(tree, { factory: str("factory"), canaryPercent: canary, dryRun: Boolean(values["dry-run"]) });
        if (!r.ok) {
          io.err(r.errors.join("\n"));
          return 1;
        }
        io.out(`${r.dryRun ? "Would apply" : canary ? `Applied as a ${canary}% canary` : "Applied"} ${r.factory} @ ${r.sha.slice(0, 12)}\n${formatDiff(r.diff)}`);
        return 0;
      }
      case "connect": {
        const [owner, name] = (positionals[0] ?? "").split("/");
        if (!owner || !name) throw new Error("usage: kiln connect <owner/repo>");
        const r = await client(io).connect({ owner, name, dir: str("dir"), ref: str("ref") });
        io.out(r.ok ? `Connected ${r.factory} to ${owner}/${name}; merges to ${str("ref") ?? "main"} apply automatically.` : r.errors.join("\n"));
        return r.ok ? 0 : 1;
      }
      case "factories": {
        const fs = await client(io).factories();
        io.out(table([["ID", "NAME", "SHA", "REPO", "OPEN GATES"], ...fs.map((f) => [f.id, f.name, (f.appliedSha ?? "").slice(0, 10) + (f.canary ? ` (+${f.canary.percent}% canary)` : ""), f.definitionRepo ? `${f.definitionRepo.owner}/${f.definitionRepo.name}` : "managed", String(f.openGates)])]));
        return 0;
      }
      case "send": {
        const factory = str("factory");
        if (!factory || !positionals[0]) throw new Error('usage: kiln send "<task>" --factory <id>');
        const wi = await client(io).send({ factory, title: positionals[0], body: str("body") ?? "", via: "cli" });
        io.out(`Created ${wi.id} in ${factory}. Follow it with: kiln runs --work-item ${wi.id}`);
        return 0;
      }
      case "pull": {
        const id = positionals[0];
        if (!id) throw new Error("usage: kiln pull <task>");
        const p = await client(io).pull(id);
        const dir = path(`kiln-${id}`);
        execFileSync("git", ["clone", "-q", p.cloneUrl, dir], { stdio: "pipe" });
        execFileSync("git", ["checkout", "-q", "-B", p.branch, ...(remoteHas(dir, p.branch) ? [`origin/${p.branch}`] : [])], { cwd: dir, stdio: "pipe" });
        writeFileSync(join(dir, ".kiln-task.md"), `${p.brief}\n`);
        io.out(`Checked out ${p.branch} in ${dir}. The brief is in .kiln-task.md. Hand it back with: kiln handback ${id} "what you did"`);
        return 0;
      }
      case "handback": {
        const id = positionals[0];
        if (!id) throw new Error("usage: kiln handback <task> [message]");
        await client(io).handback(id, positionals.slice(1).join(" ") || "done locally");
        io.out(`Handed ${id} back to the factory.`);
        return 0;
      }
      case "runs": {
        const c = client(io);
        const [sub, id, ...text] = positionals;
        if (sub && sub !== "list") {
          if (!id) throw new Error(`usage: kiln runs ${sub} <run>`);
          if (sub === "get") {
            const r = await c.run(id);
            io.out(values.json ? JSON.stringify(r, null, 2) : `${r.id} ${r.agent} ${r.state} (${r.source})\n${r.title ?? ""}\ncost $${r.costUsd.toFixed(2)} · root ${r.rootRunId}${r.taskId ? ` · task ${r.taskId}` : ""}${r.error ? `\nerror ${r.error.code}: ${r.error.message}` : ""}`);
          } else if (sub === "timeline") {
            const t = await c.runTimeline(id);
            io.out(t.entries.map((e) => `${e.at.slice(11, 19)} ${e.agent.padEnd(12)} ${e.type}${e.text ? `: ${e.text.split("\n")[0]}` : ""}`).join("\n"));
          } else if (sub === "transcript") io.out(await c.runTranscript(id));
          else if (sub === "followup") {
            if (!text.length) throw new Error("usage: kiln runs followup <run> <message>");
            const r = await c.followup(id, text.join(" "));
            io.out(r.delivered === "steered" ? "Sent to the running agent." : `Continued in ${r.run.id}.`);
          } else if (sub === "interrupt") {
            await c.interrupt(id);
            io.out("Interrupted; send a follow-up to continue.");
          } else if (sub === "cancel") {
            await c.cancelRun(id);
            io.out("Cancelled.");
          } else throw new Error(`unknown runs command ${sub}`);
          return 0;
        }
        const page = await c.runsPage({ factory: str("factory"), workItem: str("work-item"), state: str("state")?.split(",") as never, source: str("source")?.split(","), mine: Boolean(values.mine), limit: 50 });
        if (values.json) io.out(JSON.stringify(page, null, 2));
        else io.out(table([["RUN", "AGENT", "STATE", "SOURCE", "COST", "STARTED"], ...page.runs.map((r) => [r.id, r.agent, r.state, r.source, `$${r.costUsd.toFixed(2)}`, r.startedAt.slice(0, 19)])]));
        return 0;
      }
      case "dispatch": {
        const factory = str("factory");
        if (!factory || !positionals[0]) throw new Error('usage: kiln dispatch "<prompt>" --factory <id> [--ticket linear:ENG-1] [--mode plan]');
        const r = await client(io).dispatch(factory, { prompt: positionals.join(" "), ticket_ref: str("ticket"), mode: str("mode") as never });
        io.out(`Task ${r.taskId}${r.runId ? `, run ${r.runId}` : ""} (${r.state}). ${r.runUrl}`);
        return 0;
      }
      case "tasks": {
        const c = client(io);
        const factory = str("factory");
        const [sub, id] = positionals;
        if (sub && sub !== "list") {
          if (!factory || !id) throw new Error(`usage: kiln tasks ${sub} <task> --factory <id>`);
          if (sub === "get") {
            const t = await c.task(factory, id);
            io.out(values.json ? JSON.stringify(t, null, 2) : `${t.id} ${t.stage} (${t.state})\n${t.title}\n${t.outputs.map((o) => `- ${o.type}: ${o.url}`).join("\n")}`);
          } else if (sub === "cancel") io.out(`Cancelled ${(await c.cancelTask(factory, id)).id}.`);
          else if (sub === "outputs") io.out((await c.taskOutputs(factory, id)).outputs.map((o) => `${o.type.padEnd(18)} ${o.url}${o.title ? `  ${o.title}` : ""}`).join("\n") || "No outputs yet.");
          else throw new Error(`unknown tasks command ${sub}`);
          return 0;
        }
        const page = factory ? await c.tasks(factory, { stage: str("stage")?.split(",") as never, q: str("q"), limit: 50 }) : await c.allTasks({ stage: str("stage")?.split(",") as never, q: str("q"), limit: 50 });
        if (values.json) io.out(JSON.stringify(page, null, 2));
        else io.out(table([["TASK", "FACTORY", "STAGE", "TITLE", "UPDATED"], ...page.tasks.map((t) => [t.id, t.factory, t.stage, t.title.slice(0, 50), t.updatedAt.slice(0, 16)])]));
        return 0;
      }
      case "upload": {
        if (!positionals.length) throw new Error("usage: kiln upload <file...> [--factory <id>]");
        const files = positionals.map((p) => ({ name: p.split("/").pop()!, bytes: new Uint8Array(readFileSync(path(p))) }));
        const r = await client(io).uploadFiles(files, str("factory"));
        io.out(r.attachments.map((a) => `${a.key}  (${a.contentType}, ${a.size} bytes)`).join("\n"));
        return 0;
      }
      case "create-factory": {
        const name = str("name");
        const repos = ((values.repo as string[] | undefined) ?? []).map((r) => {
          const [owner, repo] = r.split("/");
          if (!owner || !repo) throw new Error(`--repo takes owner/name, got ${r}`);
          return { owner, name: repo };
        });
        if (!name || !repos.length) throw new Error("usage: kiln create-factory --name <n> --repo owner/name [--repo …]");
        const tracker = str("tracker") as "linear" | "jira" | undefined;
        const r = await client(io).createFactory({ name, repos, flow: values.advanced ? "advanced" : "simple", communications: { slack: Boolean(values.slack) }, ...(tracker ? { tracker: { type: tracker } } : {}), costPreset: (str("preset") as "quality" | "efficient" | undefined) ?? "quality", dryRun: Boolean(values["dry-run"]) });
        io.out(r.dryRun ? `Would create ${r.files.length} files:\n${r.files.join("\n")}` : `Created ${r.factory?.id} @ ${r.sha.slice(0, 12)} with ${r.files.length} files.`);
        return 0;
      }
      case "files": {
        if (positionals[0] !== "validate") throw new Error("usage: kiln files validate [path]");
        const tree = loadTree(path(positionals[1]));
        const c = io.client ?? new KilnClient({ baseUrl: str("url") ?? config(io).url, token: config(io).token });
        let r;
        try {
          r = await c.validateFiles(Object.entries(tree).map(([p, content]) => ({ path: p, content })));
        } catch (err) {
          io.err(`not validated: ${err instanceof Error ? err.message : String(err)}`);
          return 2;
        }
        if (values.json) io.out(JSON.stringify(r, null, 2));
        else {
          for (const d of r.diagnostics) (d.severity === "error" ? io.err : io.out)(`${d.severity} ${d.path}:${d.line}: ${d.message} [${d.code}]`);
          if (r.deferredResolutions.length) io.out(`Resolved when applied: ${r.deferredResolutions.map((d) => `${d.kind} ${d.value}`).join(", ")}`);
          io.out(r.ok ? `ok (${r.schemaVersion}); state-dependent checks run when the tree is applied.` : "invalid");
        }
        return r.ok ? 0 : 1;
      }
      case "worker": {
        const fileCfg = str("config-file") ? readConfigFile(path(str("config-file"))) : {};
        const envPairs = Object.fromEntries(((values.env as string[] | undefined) ?? []).map((e) => {
          const i = e.indexOf("=");
          return i < 0 ? [e, io.env[e] ?? ""] : [e.slice(0, i), e.slice(i + 1)];
        }));
        const cfg = WorkerConfig.parse({
          ...fileCfg,
          workerId: str("worker-id") ?? fileCfg.workerId ?? io.env.KILN_WORKER_ID,
          apiUrl: str("url") ?? fileCfg.apiUrl ?? config(io).url,
          apiKey: str("api-key") ?? io.env.KILN_WORKER_KEY ?? config(io).token,
          ...(str("backend") ? { backend: str("backend") } : {}),
          ...(str("max-concurrent-tasks") ? { maxConcurrentTasks: Number(str("max-concurrent-tasks")) } : {}),
          ...(values["one-shot"] ? { oneShot: true } : {}),
          ...(str("idle-on-complete") ? { idleOnCompleteMs: parseDuration(str("idle-on-complete")!) } : {}),
          ...((values.volumes as string[] | undefined)?.length ? { volumes: values.volumes } : {}),
          env: { ...(fileCfg.env ?? {}), ...envPairs },
          ...(values["no-cleanup"] ? { cleanup: false } : {}),
          ...(str("metrics-port") ? { metricsPort: Number(str("metrics-port")) } : {}),
          ...(str("log-level") ? { logLevel: str("log-level") } : {}),
        });
        const worker = new KilnWorker(cfg, { client: io.client, log: (l, m) => io.err(`[kiln-worker] ${l} ${m}`) });
        const stop = () => void worker.stop();
        process.once("SIGINT", stop);
        process.once("SIGTERM", stop);
        await worker.start();
        return 0;
      }
      case "stack": {
        type Svc = { service: string; surface?: string; url?: string; status: string; reason?: string; ref?: string };
        type Preview = { id: string; state: string; healthy: boolean; services: Svc[]; failed?: { service: string; reason: string; log: string[] } };
        const [sub, arg, svc] = positionals;
        const api = client(io);
        const show = (p: Preview) => {
          io.out(table([["SERVICE", "SURFACE", "STATUS", "BRANCH", "URL"], ...p.services.map((s) => [s.service, s.surface ?? "", s.status, s.ref ?? "", s.url ?? ""])]));
          if (p.failed) io.err(`${p.failed.service} failed: ${p.failed.reason}${p.failed.log.length ? `\n${p.failed.log.slice(-20).join("\n")}` : ""}`);
        };
        if (sub === "up") {
          if (!arg) throw new Error("usage: kiln stack up <factory> [--branch <branch>] [--changed owner/name ...]");
          const changed = (values.changed as string[] | undefined) ?? [];
          const p = await api.request<Preview>("POST", `/api/v1/factories/${encodeURIComponent(arg)}/stacks`, { ...(str("branch") ? { branch: str("branch") } : {}), ...(changed.length ? { changed } : {}) });
          io.out(`${p.id}: ${p.healthy ? "running" : "failed"}`);
          show(p);
          return p.healthy ? 0 : 1;
        }
        if (sub === "ls") {
          if (!arg) throw new Error("usage: kiln stack ls <factory>");
          const { stacks } = await api.request<{ stacks: Preview[] }>("GET", `/api/v1/factories/${encodeURIComponent(arg)}/stacks`);
          io.out(table([["STACK", "STATE", "SERVICES"], ...stacks.map((p) => [p.id, p.state, String(p.services.length)])]));
          return 0;
        }
        if (sub === "logs") {
          if (!arg || !svc) throw new Error("usage: kiln stack logs <stack> <service>");
          const { lines } = await api.request<{ lines: string[] }>("GET", `/api/v1/stacks/${encodeURIComponent(arg)}/services/${encodeURIComponent(svc)}/logs`);
          for (const l of lines) io.out(l);
          return 0;
        }
        if (sub === "down") {
          if (!arg) throw new Error("usage: kiln stack down <stack>");
          await api.request("DELETE", `/api/v1/stacks/${encodeURIComponent(arg)}`);
          io.out(`${arg}: destroyed`);
          return 0;
        }
        throw new Error("usage: kiln stack up|ls|logs|down");
      }
      case "inbox": {
        const items = await client(io).inbox({ all: Boolean(values.all) });
        if (!items.length) io.out("Nothing is waiting on you.");
        else io.out(table([["GATE", "KIND", "TITLE", "OPENED"], ...items.map((g) => [g.id, g.kind, g.title, g.openedAt.slice(0, 16)])]));
        return 0;
      }
      case "decide": {
        const [gate, decision, ...text] = positionals;
        if (!gate || !["approve", "reject", "answer"].includes(decision ?? "")) throw new Error("usage: kiln decide <gate> approve|reject|answer [text]");
        const g = await client(io).decide(gate, decision as "approve", text.join(" ") || undefined, "cli");
        io.out(`${g.title}: ${g.state}`);
        return 0;
      }
      case "replay": {
        if (!positionals[0]) throw new Error("usage: kiln replay <run> [--with <sha>]");
        const r = await client(io).replay(positionals[0], str("with"));
        io.out(`Replay ${r.id}: ${r.status} (definition ${r.definitionSha.slice(0, 12)})`);
        return r.status === "succeeded" ? 0 : 1;
      }
      case "steer": {
        const [run, ...text] = positionals;
        if (!run || !text.length) throw new Error("usage: kiln steer <run> <message>");
        await client(io).steer(run, text.join(" "));
        io.out("Sent.");
        return 0;
      }
      case "architect": {
        if (values.print) { io.out(ARCHITECT_MD); return 0; }
        const dir = path(positionals[0]);
        const r = installArchitect(dir, { agents: parseAgents(str("agent")), force: !!values.force });
        for (const f of r.written) io.out(`wrote ${f}`);
        for (const f of r.kept) io.out(`kept ${f} (exists; --force to overwrite)`);
        const how: Record<string, string> = { claude: "Claude Code: run /kiln-architect", cursor: "Cursor: ask the agent to use the kiln-architect rule", copilot: "Copilot: run the kiln-architect prompt" };
        io.out(["", "Now ask your coding agent to build your factory:", ...r.agents.map((a) => `  ${how[a]}  (${ARCHITECT_FILES[a].path})`), "  Codex, Gemini CLI or any other agent: \"Follow .kiln/architect.md\""].join("\n"));
        return 0;
      }
      case "scan": {
        const profile = scanRepo(path(positionals[0]));
        io.out(values.json ? JSON.stringify(profile, null, 2) : formatProfile(profile));
        return 0;
      }
      case "bench": {
        const [sub, suite] = positionals;
        if (sub === "from-prs") {
          const repo = values.repo as string[] | undefined;
          if (!repo?.[0]) throw new Error("usage: kiln bench from-prs --repo owner/name [--limit 20] [--dir kiln] [--out backtest]");
          const prs = await (io.prs ?? new GhPullRequestSource()).listMerged(repo[0], Number(str("limit") ?? 20));
          const { files, skipped } = backtestSuite(repo[0], prs, { suite: str("out") ?? "backtest" });
          const dir = path(str("dir"));
          writeTree(dir, files);
          const tasks = Object.keys(files).filter((f) => f.includes("/tasks/")).length;
          io.out(`wrote ${tasks} task${tasks === 1 ? "" : "s"} to ${join(dir, "benchmarks", str("out") ?? "backtest")}`);
          for (const s of skipped) io.out(`  #${s.number} skipped: ${s.reason}`);
          if (tasks) io.out(`Run it: kiln bench run ${str("out") ?? "backtest"} --factory <alias>`);
          return 0;
        }
        const factory = str("factory");
        if (sub !== "run" || !suite || !factory) throw new Error("usage: kiln bench run <suite> --factory <id>");
        const r = await client(io).runBenchmark(factory, suite);
        io.out(table([["CONFIG", "SUCCESS", "AVG COST", "PARETO"], ...r.summary.map((s) => [s.configuration, `${Math.round(s.successRate * 100)}%`, `$${s.avgCostUsd.toFixed(3)}`, s.pareto ? "yes" : ""])]));
        return 0;
      }
      case "metrics": {
        const factory = str("factory");
        if (!factory) throw new Error("usage: kiln metrics --factory <id>");
        const m = await client(io).metrics(factory, { since: str("since") });
        io.out(values.json ? JSON.stringify(m, null, 2) : `PRs opened ${m.prsOpened}, merged ${m.prsMerged}, autonomy ${Math.round(m.autonomy * 100)}%, cycle time ${m.cycleTimeHoursMedian ?? "–"}h, cost $${m.costUsd} ($${m.costPerMergedPrUsd ?? "–"} per merged PR)`);
        return 0;
      }
      case "token": {
        if (positionals[0] !== "create") throw new Error("usage: kiln token create --name <n> --subject <email> --grants read:*,send:webapp");
        const grants = (str("grants") ?? "read:*").split(",").map((g) => {
          const parts = g.split(":");
          const factory = parts.pop()!;
          return { scope: parts.join(":"), factory };
        });
        const r = await client(io).issueToken({ name: str("name") ?? "cli", subject: str("subject") ?? "cli", grants });
        io.out(r.token);
        return 0;
      }
      default:
        io.err(`unknown command ${cmd}\n\n${HELP}`);
        return 1;
    }
  } catch (err) {
    if (err instanceof KilnApiError) io.err(`error ${err.status}: ${err.message}`);
    else io.err(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

function remoteHas(dir: string, branch: string) {
  try {
    return execFileSync("git", ["ls-remote", "origin", `refs/heads/${branch}`], { cwd: dir, stdio: "pipe" }).toString().trim() !== "";
  } catch {
    return false;
  }
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  runCli(process.argv.slice(2), { out: (s) => console.log(s), err: (s) => console.error(s), cwd: process.cwd(), env: process.env }).then((code) => process.exit(code));
}
