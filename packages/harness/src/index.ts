import { EventEmitter } from "node:events";
import { Readable, Writable } from "node:stream";
import { query, type CanUseTool, type Options, type SDKMessage, type SDKUserMessage, type SpawnedProcess } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessType } from "@kiln/schema";
import type { ExecResult, Proc, Sandbox } from "@kiln/sandbox";

export type HarnessEvent =
  | { type: "message"; text: string }
  /** The model's thinking, when the harness exposes it; `durationMs` is how long it thought. */
  | { type: "reasoning"; text: string; durationMs?: number }
  | { type: "tool_call"; name: string; input?: unknown }
  | { type: "tool_result"; name?: string; output?: string; isError?: boolean }
  | { type: "steer"; text: string }
  /** The harness's own session id, to resume the same conversation in a later run in the same sandbox. */
  | { type: "session"; id: string }
  /** The session's running total in USD so far (not an increment); sent as the harness learns it, at the latest when the session ends. */
  | { type: "cost"; usd: number }
  /** Subscription usage (a Claude token or a ChatGPT login): share of each window used, 0..1. */
  | { type: "rate_limit"; status: string; fiveHour?: UsageWindow; sevenDay?: UsageWindow; others?: Record<string, UsageWindow> }
  | { type: "error"; text: string };

export type UsageWindow = { utilization: number; resetsAt?: string };

export type HarnessResult = { outcome: "succeeded" | "failed" | "cancelled"; summary: string; costUsd: number; turns: number };

/** What Claude's AskUserQuestion tool asks: one or more questions, each with options. */
export type AgentQuestionInput = {
  questions: { question: string; header?: string; multiSelect?: boolean; options: { label: string; description?: string }[] }[];
};

/** A person's answers by question text, or why there is no answer (the agent is told and carries on). */
export type AgentQuestionAnswer = { answers: Record<string, string> } | { denied: string };

/** An MCP server for the agent: streamable HTTP (url) or a stdio command. */
export type McpServerConfig =
  { name: string; url: string; headers?: Record<string, string> } | { name: string; command: string; args?: string[]; env?: Record<string, string> };

export type StartOptions = {
  sandbox: Sandbox;
  /** Working directory inside the sandbox, usually the repo folder. */
  cwd?: string;
  instructions: string;
  prompt: string;
  model?: string;
  skills?: { name: string; body: string; description?: string }[];
  mcpServers?: McpServerConfig[];
  env?: Record<string, string>;
  /** When set, the harness's own shell tool calls are checked against this URL before running. */
  guardUrl?: string;
  /** Continue this harness session (from a `session` event) instead of starting a new conversation. Claude Code only. */
  resume?: string;
  /**
   * Answers the agent's own questions (Claude's AskUserQuestion). The agent waits for the answer; `signal` aborts when
   * the run stops. Claude Code only; without it the agent has no way to ask.
   */
  onQuestion?: (input: AgentQuestionInput, signal: AbortSignal) => Promise<AgentQuestionAnswer>;
  /** Reasoning effort (an agent's `harness.reasoningLevel`). Claude Code only. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** The model to use when `model` is overloaded or unavailable. Claude Code only. */
  fallbackModel?: string;
};

export interface HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  /** Live steering: deliver a message to the running agent. */
  steer(text: string): Promise<void>;
  stop(): Promise<void>;
  readonly result: Promise<HarnessResult>;
}

export interface HarnessAdapter {
  readonly type: HarnessType | "fake";
  start(opts: StartOptions): Promise<HarnessSession>;
}

/** Push-based async iterable used to stream events to any number of late readers. */
export class EventStream<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiters: (() => void)[] = [];
  private closed = false;

  push(item: T) {
    this.items.push(item);
    this.flush();
  }

  close() {
    this.closed = true;
    this.flush();
  }

  private flush() {
    const w = this.waiters;
    this.waiters = [];
    w.forEach((fn) => fn());
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    let i = 0;
    while (true) {
      if (i < this.items.length) {
        yield this.items[i++]!;
        continue;
      }
      if (this.closed) return;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }
}

/**
 * Claude Code's timeout for the command-guard hook. When a hook times out, Claude Code runs the
 * command anyway, so Kiln sets it explicitly and answers before it.
 */
export const GUARD_HOOK_TIMEOUT_MS = 10 * 60_000;
/** The hook stops waiting for the guard here and blocks the command (fail closed). */
export const GUARD_HOOK_DEADLINE_MS = GUARD_HOOK_TIMEOUT_MS - 30_000;

/** The command-guard hook script; `deadlineMs` is how long it waits for the guard before it blocks. */
export function guardHook(url: string, deadlineMs = GUARD_HOOK_DEADLINE_MS): string {
  return `#!/usr/bin/env node
// Kiln command guard: Claude Code PreToolUse hook. Exit code 2 blocks the tool call.
import http from "node:http";
import https from "node:https";
import tls from "node:tls";

const GUARD = new URL(${JSON.stringify(url)});
// Claude Code runs the command when the hook times out: without an answer by then, block it.
const DEADLINE_MS = ${deadlineMs};

// Sandboxes reach the network only through the egress proxy, and Node's fetch ignores HTTPS_PROXY.
// The requests below speak to the proxy themselves, on an agent of their own: with NODE_USE_ENV_PROXY=1 (set in
// sandboxes) Node's default agent proxies a request a second time and refuses the Host header of the first.
const direct = new http.Agent();
function post(body) {
  const proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy;
  const headers = { "content-type": "application/json", "content-length": Buffer.byteLength(body), authorization: "Bearer " + (process.env.KILN_RUN_TOKEN || "") };
  const read = (resolve, reject) => (res) => {
    let text = "";
    res.on("data", (d) => (text += d));
    res.on("error", reject);
    res.on("end", () => {
      if (res.statusCode >= 300) return reject(new Error("guard answered " + res.statusCode + (res.statusCode === 401 ? " (the run token was refused: expired, or Kiln restarted with another KILN_SECRET_KEY)" : "")));
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error("the answer was not the guard's JSON (" + JSON.stringify(text.slice(0, 80)) + "); something else answers at this address"));
      }
    });
  };
  return new Promise((resolve, reject) => {
    if (!proxy) {
      const client = GUARD.protocol === "https:" ? https : http;
      const req = client.request(GUARD, { method: "POST", headers }, read(resolve, reject));
      req.on("error", reject);
      return void req.end(body);
    }
    const p = new URL(proxy);
    if (GUARD.protocol === "http:") {
      const req = http.request({ agent: direct, host: p.hostname, port: p.port || 80, method: "POST", path: GUARD.href, headers: { ...headers, host: GUARD.host } }, read(resolve, reject));
      req.on("error", reject);
      return void req.end(body);
    }
    const target = GUARD.hostname + ":" + (GUARD.port || 443);
    const connect = http.request({ agent: direct, host: p.hostname, port: p.port || 80, method: "CONNECT", path: target, headers: { host: target } });
    connect.on("connect", (res, socket) => {
      socket.on("error", reject);
      if (res.statusCode !== 200) return reject(new Error("egress proxy answered " + res.statusCode + " to CONNECT " + target));
      const req = https.request(GUARD, { method: "POST", headers, createConnection: () => tls.connect({ socket, servername: GUARD.hostname }) }, read(resolve, reject));
      req.on("error", reject);
      req.end(body);
    });
    connect.on("error", reject);
    connect.end();
  });
}

// Why the guard could not answer, in words an agent can pass on: the error code (ECONNREFUSED, ENOTFOUND, a TLS
// certificate error) and its message.
function why(err) {
  const code = err && err.code ? err.code + ": " : "";
  return code + (err && err.message ? err.message : String(err));
}

// Claude Code runs the command when a hook crashes (any exit code but 2): every failure must block.
function unreachable(command, err) {
  console.error(
    "Kiln guard unreachable at " + GUARD.href + " (" + why(err) + "), blocking: " + command + "\\n" +
      "Every shell command is checked by the Kiln guard first, so none can run until the sandbox reaches it. Stop and report this. " +
      "A Kiln admin fixes it: KILN_SANDBOX_URL must be an address of the Kiln API that sandboxes reach through the egress proxy " +
      "(for example http://api:4000 in Docker Compose), and the proxy must allow its host.",
  );
  process.exit(2);
}

let input = "";
let command = "";
process.on("uncaughtException", (err) => unreachable(command, err));
process.stdin.on("data", (d) => (input += d));
process.stdin.on("end", async () => {
  const event = JSON.parse(input || "{}");
  command = event.tool_input?.command;
  if (!command) process.exit(0);
  setTimeout(() => {
    console.error("No answer from the Kiln guard in time, blocking: " + command);
    process.exit(2);
  }, DEADLINE_MS);
  try {
    const { verdict, reason } = await post(JSON.stringify({ command, cwd: process.cwd() }));
    if (verdict === "allow") process.exit(0);
    console.error((reason ? "Kiln guardrail, " + reason : "Blocked by the Kiln guardrail") + ": " + command);
    process.exit(2);
  } catch (err) {
    unreachable(command, err);
  }
});
`;
}

/**
 * Writes the factory's skills into the harness's skills folder and git-excludes exactly those files, so a
 * run's auto-commit never puts them in the pull request. A skill file the repository already has (its own
 * skill of the same name) is left alone: the repository's version wins and stays under version control.
 */
export async function writeSkills(opts: StartOptions, dir: string) {
  const prefix = opts.cwd ? `${opts.cwd}/` : "";
  const written: string[] = [];
  for (const s of opts.skills ?? []) {
    const path = `${dir}/${s.name}/SKILL.md`;
    if ((await opts.sandbox.readFile(`${prefix}${path}`)) !== undefined) continue;
    const fm = `---\nname: ${s.name}\ndescription: ${JSON.stringify(s.description ?? s.name)}\n---\n`;
    await opts.sandbox.writeFile(`${prefix}${path}`, `${fm}${s.body}\n`);
    written.push(path);
  }
  if (!written.length) return;
  const lines = written.map((p) => `/${p}`).join("\n");
  const quoted = `'${lines.replace(/'/g, `'\\''`)}'`;
  await opts.sandbox.exec(
    `f=$(git rev-parse --git-path info/exclude 2>/dev/null) && mkdir -p "$(dirname "$f")" && printf '%s\\n' ${quoted} >> "$f" || true`,
    { ...(opts.cwd ? { cwd: opts.cwd } : {}), trusted: true },
  );
}

function parseJson(line: string): Record<string, any> | undefined {
  try {
    const v = JSON.parse(line);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The docker CLI's own noise on stderr, which says nothing about why the agent stopped. */
const DOCKER_CLI_WARNING = /^WARNING: Error loading config file/;

/** Why a process failed: its stderr without docker's noise, then the last lines it printed that were not JSON. */
function failureText(exit: ExecResult, plain: string[]): string {
  const stderr = exit.stderr
    .split("\n")
    .filter((l) => l.trim() && !DOCKER_CLI_WARNING.test(l))
    .join("\n");
  return [stderr, ...plain.slice(-20)].filter(Boolean).join("\n") || `exited with code ${exit.code}`;
}

/** Shared session plumbing: runs one or more processes in sequence and streams normalized events. */
abstract class CliSession implements HarnessSession {
  readonly events = new EventStream<HarnessEvent>();
  readonly result: Promise<HarnessResult>;
  protected costUsd = 0;
  /** The running total the last `cost` event carried. */
  private reportedCostUsd = 0;
  protected turns = 0;
  protected summary = "";
  protected failed = false;
  protected cancelled = false;
  protected proc?: Proc;
  protected readonly queued: string[] = [];
  private resolve!: (r: HarnessResult) => void;

  constructor() {
    this.result = new Promise((r) => (this.resolve = r));
  }

  /** When the last event arrived, to time the model's thinking. */
  protected lastEventAt = Date.now();

  protected emit(e: HarnessEvent) {
    this.lastEventAt = Date.now();
    this.events.push(e);
  }

  protected abstract handle(line: string): void;

  protected async pump(proc: Proc) {
    this.proc = proc;
    // Output that is not the CLI's JSON, such as docker exec's "OCI runtime exec failed" (printed on stdout).
    const plain: string[] = [];
    for await (const line of proc.lines) {
      if (!line.trim()) continue;
      if (!parseJson(line)) plain.push(line.trim());
      this.handle(line);
    }
    const exit = await proc.exit;
    if (exit.code !== 0 && !this.cancelled) {
      this.failed = true;
      const text = failureText(exit, plain);
      this.emit({ type: "error", text });
      if (!this.summary) this.summary = text;
    }
  }

  /** Sends the running total when it changed since the last `cost` event. */
  protected reportCost() {
    if (this.costUsd === this.reportedCostUsd) return;
    this.reportedCostUsd = this.costUsd;
    this.emit({ type: "cost", usd: this.costUsd });
  }

  protected finish() {
    this.reportCost();
    this.events.close();
    this.resolve({
      outcome: this.cancelled ? "cancelled" : this.failed ? "failed" : "succeeded",
      summary: this.summary,
      costUsd: this.costUsd,
      turns: this.turns,
    });
  }

  async stop() {
    this.cancelled = true;
    this.proc?.kill();
  }

  abstract steer(text: string): Promise<void>;
}

/**
 * Claude Code through the Claude Agent SDK. The SDK runs here; the CLI it drives runs inside the
 * sandbox (`spawnClaudeCodeProcess`) with only the run's environment. Steering sends another user message.
 */
export class ClaudeCodeAdapter implements HarnessAdapter {
  readonly type = "claude-code" as const;

  constructor(private readonly bin = "claude") {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    const prefix = opts.cwd ? `${opts.cwd}/` : "";
    await writeSkills(opts, ".claude/skills");
    // Run config lives in .kiln/ (git-excluded): the MCP config carries the run token, so it goes in a file rather
    // than on the command line, and the repository's own .mcp.json and .claude/settings.json are left alone.
    const extraArgs: Record<string, string | null> = {};
    if (opts.mcpServers?.length) {
      const mcpServers = Object.fromEntries(
        opts.mcpServers.map((s) => [
          s.name,
          "url" in s ? { type: "http", url: s.url, headers: s.headers } : { type: "stdio", command: s.command, args: s.args ?? [], env: s.env ?? {} },
        ]),
      );
      await opts.sandbox.writeFile(`${prefix}.kiln/mcp.json`, JSON.stringify({ mcpServers }, null, 2));
      extraArgs["mcp-config"] = ".kiln/mcp.json";
    }
    let settings: string | undefined;
    if (opts.guardUrl) {
      await opts.sandbox.writeFile(`${prefix}.kiln/kiln-guard.mjs`, guardHook(opts.guardUrl));
      await opts.sandbox.writeFile(
        `${prefix}.kiln/claude-settings.json`,
        JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node .kiln/kiln-guard.mjs", timeout: GUARD_HOOK_TIMEOUT_MS / 1000 }] }] } }, null, 2),
      );
      settings = ".kiln/claude-settings.json";
    }
    const session = new ClaudeSdkSession(opts.prompt);
    const options: Options = {
      pathToClaudeCodeExecutable: this.bin,
      // Without it the SDK starts from the host's environment; the sandbox gets the run's variables only.
      env: { ...opts.env },
      systemPrompt: { type: "preset", preset: "claude_code", append: opts.instructions },
      // With a question callback Claude asks Kiln about each tool: every tool is allowed, and AskUserQuestion goes to a person.
      ...(opts.onQuestion
        ? { permissionMode: "default" as const, canUseTool: answerQuestions(opts.onQuestion), disallowedTools: ["mcp__kiln__ask_user"] }
        : { permissionMode: "bypassPermissions" as const, allowDangerouslySkipPermissions: true }),
      ...(opts.resume ? { resume: opts.resume } : {}),
      ...(opts.effort ? { effort: opts.effort } : {}),
      ...(opts.fallbackModel && opts.fallbackModel !== opts.model ? { fallbackModel: opts.fallbackModel } : {}),
      abortController: session.abort,
      extraArgs,
      ...(settings ? { settings } : {}),
      ...(opts.model ? { model: opts.model } : {}),
      spawnClaudeCodeProcess: (spawn) => session.attach(opts.sandbox.spawn(spawn.command, spawn.args, { cwd: opts.cwd, env: stringEnv(spawn.env) })),
    };
    session.run(query({ prompt: session.input, options }));
    return session;
  }
}

function stringEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string"));
}

/**
 * A sandbox process as the SDK's SpawnedProcess: line-oriented stdin and stdout become Node streams. Only JSON
 * reaches the SDK; other output (docker exec prints "OCI runtime exec failed" on stdout) is kept for `onExit`.
 */
function spawnedProcess(proc: Proc, onExit: (r: ExecResult, plain: string[]) => void): SpawnedProcess {
  const plain: string[] = [];
  const emitter = new EventEmitter();
  let exitCode: number | null = null;
  let killed = false;
  let partial = "";
  const stdin = new Writable({
    write(chunk, _enc, done) {
      const lines = (partial + String(chunk)).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) if (line) proc.write(line);
      done();
    },
    final(done) {
      if (partial) proc.write(partial);
      partial = "";
      proc.closeStdin();
      done();
    },
  });
  const stdout = Readable.from(
    (async function* () {
      for await (const line of proc.lines) {
        if (!line.trim()) continue;
        if (parseJson(line)) yield `${line}\n`;
        else plain.push(line.trim());
      }
    })(),
  );
  void proc.exit.then((r) => {
    exitCode = r.code;
    onExit(r, plain);
    emitter.emit("exit", r.code, null);
  });
  return {
    stdin,
    stdout,
    get killed() {
      return killed;
    },
    get exitCode() {
      return exitCode;
    },
    kill: () => {
      killed = true;
      proc.kill();
      return true;
    },
    on: (event: string, listener: (...args: unknown[]) => void) => void emitter.on(event, listener),
    once: (event: string, listener: (...args: unknown[]) => void) => void emitter.once(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) => void emitter.off(event, listener),
  } as SpawnedProcess;
}

class ClaudeSdkSession implements HarnessSession {
  readonly events = new EventStream<HarnessEvent>();
  readonly result: Promise<HarnessResult>;
  readonly abort = new AbortController();
  /** User messages for the SDK: the prompt, then steering; closed once Claude reports its result. */
  private readonly messages = new EventStream<SDKUserMessage>();
  private resolve!: (r: HarnessResult) => void;
  private costUsd = 0;
  private turns = 0;
  private summary = "";
  private failed = false;
  private cancelled = false;
  private done = false;
  /** The CLI's exit and the non-JSON lines it printed (still filling while its stdout drains). */
  private exit?: { result: ExecResult; plain: string[] };
  /** When the last event arrived, to time the model's thinking. */
  private lastEventAt = Date.now();

  constructor(prompt: string) {
    this.result = new Promise((r) => (this.resolve = r));
    this.push(prompt);
  }

  get input(): AsyncIterable<SDKUserMessage> {
    return this.messages;
  }

  attach(proc: Proc): SpawnedProcess {
    return spawnedProcess(proc, (r, plain) => (this.exit = { result: r, plain }));
  }

  run(messages: AsyncIterable<SDKMessage>) {
    void (async () => {
      let error: string | undefined;
      try {
        for await (const msg of messages) this.handle(msg);
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      try {
        // A process that died before Claude reported a result failed, whether or not the SDK noticed.
        const exitFailure = this.exit && this.exit.result.code !== 0 ? failureText(this.exit.result, this.exit.plain) : undefined;
        if ((error !== undefined || (!this.done && exitFailure)) && !this.cancelled) {
          const text = exitFailure ?? error!;
          this.failed = true;
          this.emit({ type: "error", text });
          if (!this.summary) this.summary = text;
        }
      } finally {
        this.messages.close();
        this.finish();
      }
    })();
  }

  private push(text: string) {
    this.messages.push({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "" });
  }

  private emit(e: HarnessEvent) {
    this.lastEventAt = Date.now();
    this.events.push(e);
  }

  private handle(msg: SDKMessage) {
    if (msg.type === "system" && msg.subtype === "init" && msg.session_id) this.emit({ type: "session", id: msg.session_id });
    else if (msg.type === "assistant") {
      this.turns++;
      const now = Date.now();
      for (const c of msg.message.content) {
        // Thinking time: from the previous event to this message.
        if (c.type === "thinking" && c.thinking) this.emit({ type: "reasoning", text: c.thinking, durationMs: now - this.lastEventAt });
        if (c.type === "text") this.emit({ type: "message", text: c.text });
        if (c.type === "tool_use") this.emit({ type: "tool_call", name: c.name, input: c.input });
      }
    } else if (msg.type === "user") {
      const content = msg.message.content;
      for (const c of Array.isArray(content) ? content : []) {
        if (c.type === "tool_result") {
          const output = Array.isArray(c.content) ? c.content.map((x) => ("text" in x ? x.text : "")).join("") : String(c.content ?? "");
          this.emit({ type: "tool_result", output, isError: Boolean(c.is_error) });
        }
      }
    } else if (msg.type === "rate_limit_event") {
      this.emit(rateLimitEvent(msg.rate_limit_info as RateLimitInfo));
    } else if (msg.type === "result") {
      this.costUsd = Number(msg.total_cost_usd ?? 0);
      if (this.costUsd) this.emit({ type: "cost", usd: this.costUsd });
      this.summary = msg.subtype === "success" ? msg.result : (msg.errors ?? []).join("; ");
      this.failed = msg.is_error || msg.subtype !== "success";
      this.done = true;
      this.messages.close();
    }
  }

  private finish() {
    this.events.close();
    this.resolve({
      outcome: this.cancelled ? "cancelled" : this.failed ? "failed" : "succeeded",
      summary: this.summary,
      costUsd: this.costUsd,
      turns: this.turns,
    });
  }

  async steer(text: string) {
    if (this.done) throw new Error("session already finished");
    this.push(text);
    this.emit({ type: "steer", text });
  }

  async stop() {
    this.cancelled = true;
    this.abort.abort();
  }
}

/** Claude's permission callback: allow every tool; send AskUserQuestion to a person and hand Claude the answers. */
export function answerQuestions(onQuestion: NonNullable<StartOptions["onQuestion"]>): CanUseTool {
  return async (toolName, input, { signal }) => {
    if (toolName !== "AskUserQuestion") return { behavior: "allow", updatedInput: input };
    const asked = input as AgentQuestionInput;
    if (!Array.isArray(asked.questions) || !asked.questions.length) return { behavior: "deny", message: "AskUserQuestion needs a questions array." };
    try {
      const answer = await onQuestion({ questions: asked.questions }, signal);
      if ("denied" in answer) return { behavior: "deny", message: answer.denied };
      return { behavior: "allow", updatedInput: { questions: asked.questions, answers: answer.answers } };
    } catch (err) {
      return { behavior: "deny", message: `The question could not be asked: ${err instanceof Error ? err.message : String(err)}` };
    }
  };
}

type RateLimitInfo = { status?: string; unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number }> };

/** Subscription usage from Claude Code's rate_limit_event: the 5-hour and 7-day windows, and any others by name. */
function rateLimitEvent(info: RateLimitInfo): HarnessEvent {
  const window = (w: { utilization?: number; resetsAt?: number } | undefined): UsageWindow | undefined =>
    typeof w?.utilization === "number"
      ? { utilization: w.utilization, ...(w.resetsAt ? { resetsAt: new Date(w.resetsAt * 1000).toISOString() } : {}) }
      : undefined;
  const fiveHour = window(info.unifiedWindows?.five_hour);
  const sevenDay = window(info.unifiedWindows?.seven_day);
  // Other windows Claude Code reports (a model's own weekly limit, for example), by their names.
  const others = Object.fromEntries(
    Object.entries(info.unifiedWindows ?? {})
      .filter(([k]) => k !== "five_hour" && k !== "seven_day")
      .map(([k, w]) => [k, window(w)])
      .filter((e): e is [string, UsageWindow] => Boolean(e[1])),
  );
  return {
    type: "rate_limit",
    status: String(info.status ?? "allowed"),
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {}),
    ...(Object.keys(others).length ? { others } : {}),
  };
}

/**
 * Codex's own Amazon Bedrock providers, for a run that has Bedrock credentials (an API key or access keys) and no
 * OpenAI key or ChatGPT login: `amazon-bedrock` (Mantle) for an `openai.*` model, else `amazon-bedrock-runtime`
 * (cross-Region inference profiles such as `global.openai.*`), which has no hosted web search.
 */
export function codexProviderArgs(env: Record<string, string>, model?: string): string[] {
  if (env.OPENAI_API_KEY || env.CODEX_API_KEY || env.CODEX_HOME) return [];
  if (!env.AWS_BEARER_TOKEN_BEDROCK && !env.AWS_ACCESS_KEY_ID) return [];
  return model?.startsWith("openai.")
    ? ["-c", 'model_provider="amazon-bedrock"']
    : ["-c", 'model_provider="amazon-bedrock-runtime"', "-c", 'web_search="disabled"'];
}

/** Codex `exec --json`; steering is delivered by resuming the session after the current turn. */
export class CodexAdapter implements HarnessAdapter {
  readonly type = "codex" as const;

  constructor(private readonly bin = "codex") {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    await writeSkills(opts, ".agents/skills");
    const session = new ResumingSession(
      opts,
      (message, resume) => [
        ...codexProviderArgs(opts.env ?? {}, opts.model),
        "exec",
        ...(resume ? ["resume", "--last"] : []),
        "--json",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        ...(opts.model ? ["-m", opts.model] : []),
        message,
      ],
      this.bin,
      codexLine,
    );
    session.begin(`${opts.instructions}\n\n${opts.prompt}`);
    return session;
  }
}

/** OpenCode `run --format json`; steering continues the same session. */
export class OpenCodeAdapter implements HarnessAdapter {
  readonly type = "opencode" as const;

  constructor(private readonly bin = "opencode") {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    await writeSkills(opts, ".opencode/skills");
    await opts.sandbox.writeFile(`${opts.cwd ? `${opts.cwd}/` : ""}AGENTS.md`, `${opts.instructions}\n`);
    const session = new ResumingSession(
      opts,
      (message, resume) => ["run", ...(resume ? ["--continue"] : []), "--format", "json", ...(opts.model ? ["-m", opts.model] : []), message],
      this.bin,
      openCodeLine,
    );
    session.begin(opts.prompt);
    return session;
  }
}

type LineHandler = (
  msg: Record<string, any>,
  s: { emit: (e: HarnessEvent) => void; addCost: (n: number) => void; setSummary: (t: string) => void; fail: () => void; turn: () => void },
) => void;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/**
 * When a ChatGPT plan's usage limit stopped Codex, the time it resets: "… or try again in 2 days 3 hours 5 minutes.",
 * "try again at 3:04 PM" (today, or tomorrow once that time has passed) or "try again at Oct 25th, 2026 3:04 PM".
 * Codex prints its local time; Kiln reads it in the server's time zone. An hour from now when the message gives
 * neither. Undefined for any other error.
 */
export function codexUsageLimitReset(message: string, now = new Date()): string | undefined {
  if (!/usage limit|usage_limit_reached/i.test(message)) return undefined;
  const at = /try again at (?:([a-z]{3})[a-z]* (\d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?(\d{1,2}):(\d{2}) ?([ap]m)/i.exec(message);
  const month = at?.[1] ? MONTHS.indexOf(at[1].toLowerCase()) : -1;
  if (at && (!at[1] || month >= 0)) {
    const hours = (Number(at[4]) % 12) + (at[6]!.toLowerCase() === "pm" ? 12 : 0);
    const date = at[1]
      ? new Date(Number(at[3]), month, Number(at[2]), hours, Number(at[5]))
      : new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, Number(at[5]));
    if (!at[1] && date <= now) date.setDate(date.getDate() + 1);
    return date.toISOString();
  }
  const span = /try again in ([^.]+)/i.exec(message)?.[1] ?? "";
  const part = (unit: string) => Number(new RegExp(`(\\d+)\\s*${unit}`, "i").exec(span)?.[1] ?? 0);
  const minutes = part("day") * 1440 + part("hour") * 60 + part("min");
  return new Date(now.getTime() + (minutes || 60) * 60_000).toISOString();
}

function codexLine(msg: Record<string, any>, s: Parameters<LineHandler>[1]) {
  if (msg.type === "item.completed") {
    const item = msg.item ?? {};
    if (item.type === "agent_message") {
      s.emit({ type: "message", text: item.text });
      s.setSummary(item.text);
    } else if (item.type === "reasoning" && item.text) {
      s.emit({ type: "reasoning", text: item.text });
    } else if (item.type === "mcp_tool_call") {
      s.emit({ type: "tool_call", name: `${item.server}.${item.tool}`, input: item.arguments });
      if (item.result !== undefined || item.error)
        s.emit({
          type: "tool_result",
          name: `${item.server}.${item.tool}`,
          output: JSON.stringify(item.error ?? item.result).slice(0, 4000),
          isError: Boolean(item.error),
        });
    } else if (item.type === "command_execution") {
      s.emit({ type: "tool_call", name: "shell", input: { command: item.command } });
      s.emit({ type: "tool_result", name: "shell", output: item.aggregated_output, isError: item.exit_code !== 0 });
    } else if (item.type === "file_change") {
      s.emit({ type: "tool_call", name: "apply_patch", input: item.changes });
    }
  } else if (msg.type === "turn.completed") {
    s.turn();
    const u = msg.usage ?? {};
    // Codex reports tokens, not dollars; cost is estimated by the gateway price table upstream. Rough per-million
    // rates: $1.25 input, $0.125 cached input (input_tokens includes the cached ones), $10 output.
    const cached = Math.min(u.cached_input_tokens ?? 0, u.input_tokens ?? 0);
    s.addCost((((u.input_tokens ?? 0) - cached) * 1.25 + cached * 0.125 + (u.output_tokens ?? 0) * 10) / 1_000_000);
  } else if (msg.type === "turn.failed" || msg.type === "error") {
    const text: string = msg.error?.message ?? msg.message ?? "codex failed";
    // A ChatGPT login out of usage: report it like Claude's windows so the pool skips it until the reset.
    const resetsAt = codexUsageLimitReset(text);
    if (resetsAt) s.emit({ type: "rate_limit", status: "rejected", fiveHour: { utilization: 1, resetsAt } });
    s.emit({ type: "error", text });
    s.fail();
  }
}

function openCodeLine(msg: Record<string, any>, s: Parameters<LineHandler>[1]) {
  const part = msg.part ?? {};
  if (msg.type === "text") {
    s.emit({ type: "message", text: part.text });
    s.setSummary(part.text);
  } else if (msg.type === "tool_use") {
    s.emit({ type: "tool_call", name: part.tool, input: part.state?.input });
    if (part.state?.output !== undefined) s.emit({ type: "tool_result", name: part.tool, output: String(part.state.output) });
  } else if (msg.type === "step_finish") {
    s.turn();
    s.addCost(Number(part.cost ?? 0));
  } else if (msg.type === "error") {
    s.emit({ type: "error", text: msg.error?.data?.message ?? msg.error?.message ?? "opencode failed" });
    s.fail();
  }
}

class ResumingSession extends CliSession {
  private running = false;

  constructor(
    private readonly opts: StartOptions,
    private readonly argsFor: (message: string, resume: boolean) => string[],
    private readonly bin: string,
    private readonly onLine: LineHandler,
  ) {
    super();
  }

  begin(first: string) {
    void this.loop(first);
  }

  private async loop(first: string) {
    let message: string | undefined = first;
    let resume = false;
    while (message !== undefined && !this.cancelled && !this.failed) {
      this.running = true;
      const proc = this.opts.sandbox.spawn(this.bin, this.argsFor(message, resume), { cwd: this.opts.cwd, env: this.opts.env });
      // The prompt is an argument; stdin stays piped by `docker exec -i`. Codex (0.163+) reads piped stdin to EOF
      // before it starts, so leaving it open hangs the run. Steering resumes the session instead of writing here.
      proc.closeStdin();
      await this.pump(proc);
      this.running = false;
      message = this.queued.shift();
      resume = true;
    }
    this.finish();
  }

  protected handle(line: string) {
    const msg = parseJson(line);
    if (!msg) return;
    this.onLine(msg, {
      emit: (e) => this.emit(e),
      addCost: (n) => {
        this.costUsd += n;
        this.reportCost();
      },
      setSummary: (t) => (this.summary = t),
      fail: () => (this.failed = true),
      turn: () => this.turns++,
    });
  }

  async steer(text: string) {
    if (!this.running && this.queued.length === 0 && this.turns > 0) throw new Error("session already finished");
    this.queued.push(text);
    this.emit({ type: "steer", text });
  }
}

export type FakeScriptContext = {
  opts: StartOptions;
  emit: (e: HarnessEvent) => void;
  /** Resolves with the next steering message, or undefined if none arrives within `ms`. */
  nextSteer: (ms?: number) => Promise<string | undefined>;
  steering: string[];
  signal: { cancelled: boolean };
};

export type FakeScript = (ctx: FakeScriptContext) => Promise<Partial<HarnessResult> | void>;

/** Scripted harness for tests and offline dev; scripts can touch the sandbox like a real agent. */
export class FakeHarness implements HarnessAdapter {
  readonly type = "fake" as const;
  readonly started: StartOptions[] = [];

  constructor(private readonly script: FakeScript) {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    this.started.push(opts);
    const events = new EventStream<HarnessEvent>();
    const steering: string[] = [];
    const waiters: ((s: string) => void)[] = [];
    const signal = { cancelled: false };
    let finished = false;
    const ctx: FakeScriptContext = {
      opts,
      emit: (e) => events.push(e),
      steering,
      signal,
      nextSteer: (ms = 1000) =>
        new Promise((resolve) => {
          const t = setTimeout(() => resolve(undefined), ms);
          waiters.push((s) => {
            clearTimeout(t);
            resolve(s);
          });
        }),
    };
    const result = (async (): Promise<HarnessResult> => {
      try {
        const r = (await this.script(ctx)) ?? {};
        return { outcome: signal.cancelled ? "cancelled" : "succeeded", summary: "", costUsd: 0, turns: 1, ...r };
      } catch (err) {
        events.push({ type: "error", text: err instanceof Error ? err.message : String(err) });
        return { outcome: "failed", summary: err instanceof Error ? err.message : String(err), costUsd: 0, turns: 1 };
      } finally {
        finished = true;
        events.close();
      }
    })();
    return {
      events,
      result,
      steer: async (text) => {
        if (finished) throw new Error("session already finished");
        steering.push(text);
        events.push({ type: "steer", text });
        waiters.shift()?.(text);
      },
      stop: async () => {
        signal.cancelled = true;
      },
    };
  }
}

/** Streaming JSON events shared by the Gemini CLI and Pi: message, tool_use/tool_result, result/error. */
function streamJsonLine(msg: Record<string, any>, s: Parameters<LineHandler>[1]) {
  const text = typeof msg.content === "string" ? msg.content : typeof msg.text === "string" ? msg.text : undefined;
  if ((msg.type === "message" || msg.type === "assistant") && text && msg.role !== "user") {
    s.emit({ type: "message", text });
    s.setSummary(text);
  } else if (msg.type === "tool_use" || msg.type === "tool_call") {
    s.emit({ type: "tool_call", name: String(msg.tool_name ?? msg.name ?? "tool"), input: msg.parameters ?? msg.args ?? msg.input });
  } else if (msg.type === "tool_result") {
    s.emit({
      type: "tool_result",
      name: msg.tool_name ?? msg.name,
      output: String(msg.output ?? msg.result ?? ""),
      isError: msg.status === "error" || msg.isError === true,
    });
  } else if (msg.type === "result" || msg.type === "turn_end" || msg.type === "agent_end") {
    s.turn();
    const cost = msg.stats?.cost_usd ?? msg.usage?.cost?.total ?? msg.cost;
    if (typeof cost === "number") s.addCost(cost);
    if (msg.status === "error") s.fail();
  } else if (msg.type === "error") {
    s.emit({ type: "error", text: String(msg.message ?? msg.error ?? "harness failed") });
    s.fail();
  }
}

/** Gemini CLI headless mode (`gemini -p … --output-format stream-json`); steering resumes the latest session. */
export class GeminiAdapter implements HarnessAdapter {
  readonly type = "gemini" as const;

  constructor(private readonly bin = "gemini") {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    await writeSkills(opts, ".gemini/skills");
    await opts.sandbox.writeFile(`${opts.cwd ? `${opts.cwd}/` : ""}GEMINI.md`, `${opts.instructions}\n`);
    const session = new ResumingSession(
      opts,
      (message, resume) => [
        ...(resume ? ["--resume", "latest"] : []),
        "--output-format",
        "stream-json",
        "--yolo",
        ...(opts.model ? ["-m", opts.model] : []),
        "-p",
        message,
      ],
      this.bin,
      streamJsonLine,
    );
    session.begin(opts.prompt);
    return session;
  }
}

/** Pi coding agent in JSON mode; steering continues the same session. */
export class PiAdapter implements HarnessAdapter {
  readonly type = "pi" as const;

  constructor(private readonly bin = "pi") {}

  async start(opts: StartOptions): Promise<HarnessSession> {
    await writeSkills(opts, ".pi/skills");
    await opts.sandbox.writeFile(`${opts.cwd ? `${opts.cwd}/` : ""}AGENTS.md`, `${opts.instructions}\n`);
    const session = new ResumingSession(
      opts,
      (message, resume) => [...(resume ? ["--continue"] : []), "--mode", "json", ...(opts.model ? ["--model", opts.model] : []), "-p", message],
      this.bin,
      streamJsonLine,
    );
    session.begin(opts.prompt);
    return session;
  }
}

export function adapterFor(type: HarnessType): HarnessAdapter {
  switch (type) {
    case "claude-code":
      return new ClaudeCodeAdapter();
    case "codex":
      return new CodexAdapter();
    case "opencode":
      return new OpenCodeAdapter();
    case "gemini":
      return new GeminiAdapter();
    case "pi":
      return new PiAdapter();
  }
}
