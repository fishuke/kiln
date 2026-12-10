import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTestKiln, sampleTree, type WorkItem } from "@kiln/engine";
import { ClaudeCodeAdapter } from "@kiln/harness";
import { FakeForge } from "@kiln/integrations";
import { describe, expect, it } from "vitest";

/**
 * The whole Simple factory pipeline with a real Claude Code agent: a person files a small bug or refactor, the agent
 * fixes it in its sandbox, Kiln pushes the branch and opens the pull request, and a change a person can see comes with
 * a video linked from the pull request.
 *
 * Needs the `claude` CLI with working credentials (Anthropic or Bedrock) and Playwright with Chromium on the host:
 *   KILN_LIVE_CLAUDE=1 pnpm vitest run e2e/live-factory-pipeline.test.ts
 */
const live = process.env.KILN_LIVE_CLAUDE === "1";
const model = process.env.KILN_LIVE_MODEL ?? "claude-sonnet-5-5";
const REPO = { owner: "acme", name: "web" };

/** A tiny app with two real bugs: a function and a page. */
const APP: Record<string, string> = {
  "README.md": "# web\n\nA tiny shop page. Run the tests with `npm test`. Open `index.html` in a browser to see the page.\n",
  "package.json": JSON.stringify({ name: "web", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
  "src/cart.js": [
    "/** The total of a cart's lines, in cents. */",
    "export function cartTotal(lines) {",
    "  let total = 0;",
    "  for (let i = 1; i < lines.length; i++) total += lines[i].price * lines[i].quantity;",
    "  return total;",
    "}",
    "",
  ].join("\n"),
  "src/cart.test.js": [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    'import { cartTotal } from "./cart.js";',
    "",
    'test("an empty cart costs nothing", () => assert.equal(cartTotal([]), 0));',
    "",
  ].join("\n"),
  "index.html": [
    "<!doctype html>",
    '<html lang="en">',
    "<head><meta charset=\"utf-8\"><title>Shop</title></head>",
    "<body>",
    "  <h1>Shop</h1>",
    '  <p>Items in cart: <span id="count">0</span></p>',
    '  <button id="add">Add to cart</button>',
    "  <script>",
    "    let count = 0;",
    '    document.getElementById("add").addEventListener("click", () => {',
    "      count += 2;",
    '      document.getElementById("count").textContent = String(count);',
    "    });",
    "  </script>",
    "</body>",
    "</html>",
    "",
  ].join("\n"),
};

function liveFactory() {
  const forge = new FakeForge();
  forge.createRepo(REPO, APP);
  const tree = sampleTree();
  tree["factory.yaml"] = `${tree["factory.yaml"]!.replace("model: claude-sonnet-5-5", `model: ${model}`)}flow: simple\n`;
  const { kiln } = createTestKiln({ forge, preview: false, harness: () => {
      const real = new ClaudeCodeAdapter("claude");
      return { type: real.type, start: (o) => (process.env.KILN_LIVE_DEBUG && console.error("INSTRUCTIONS:\n" + o.instructions), real.start(o)) } as ClaudeCodeAdapter;
    }, tree });
  return { kiln, forge };
}

/** The pull request's branch, checked out fresh from the forge. */
function checkout(forge: FakeForge, branch: string) {
  const dir = mkdtempSync(join(tmpdir(), "kiln-live-checkout-"));
  execFileSync("git", ["clone", "-q", "-b", branch, forge.cloneUrl(REPO), dir]);
  return dir;
}

async function fileATask(kiln: ReturnType<typeof liveFactory>["kiln"], title: string, body: string): Promise<WorkItem> {
  const wi = await kiln.workflow.create({ factory: "webapp", title, body, source: { provider: "api" }, requester: "alice@acme.test" });
  void kiln.workflow.advance(wi.id);
  return wi;
}

async function turnFinished(kiln: ReturnType<typeof liveFactory>["kiln"], wi: WorkItem, ms = 600_000) {
  const start = Date.now();
  for (;;) {
    const now = kiln.workflow.get(wi.id)!;
    const live = kiln.runs.list({ workItemId: wi.id }).some((r) => kiln.runs.isLive(r.id));
    if (!live && ["handed_off", "blocked", "complete", "cancelled", "failed"].includes(now.state) && kiln.runs.list({ workItemId: wi.id }).length) return now;
    if (Date.now() - start > ms) throw new Error(`the turn did not finish; state ${now.state}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

describe.skipIf(!live)("live: the Simple factory pipeline with a real agent", () => {
  it("fixes a small bug with a test and opens the pull request", async () => {
    // Given a Simple factory on a repository whose cart total skips the first line
    const { kiln, forge } = liveFactory();
    // When a person files the bug
    const wi = await fileATask(kiln, "Cart total skips the first item", "cartTotal in src/cart.js leaves out the first line of the cart. A cart with one line of 2 x 500 cents should cost 1000. Fix it and add a test.");
    const done = await turnFinished(kiln, wi);
    // Then the agent's turn succeeded and Kiln opened the pull request on the factory's repository
    const runs = kiln.runs.list({ workItemId: wi.id });
    if (!runs.some((r) => r.status === "succeeded")) console.error(JSON.stringify(runs.map((r) => ({ status: r.status, error: r.error, summary: r.summary, events: kiln.runs.events(r.id).slice(-8) })), null, 1));
    expect(runs.map((r) => r.status)).toContain("succeeded");
    expect(done.state).toBe("handed_off");
    const pr = forge.pulls.find((p) => p.repo === `${REPO.owner}/${REPO.name}`);
    expect(pr, "a pull request was opened").toBeDefined();
    expect(pr!.head).toMatch(/^kiln\//);
    // And the branch carries the fix and a test for it, and the tests pass
    const dir = checkout(forge, pr!.head);
    const cart = readFileSync(join(dir, "src/cart.js"), "utf8");
    expect(cart).not.toMatch(/let i = 1/);
    const out = execFileSync("node", ["--test"], { cwd: dir, encoding: "utf8" });
    expect(out).toMatch(/# fail 0/);
    expect(readFileSync(join(dir, "src/cart.test.js"), "utf8")).toMatch(/1000/);
    await kiln.runs.releaseSession(wi.id);
  }, 900_000);

  it("does a small refactor without changing behavior and opens the pull request", async () => {
    // Given a Simple factory on the same repository
    const { kiln, forge } = liveFactory();
    // When a person asks for a small refactor
    const wi = await fileATask(kiln, "Extract the line total", "In src/cart.js, move the price times quantity of one line into an exported function lineTotal(line) and use it in cartTotal. Change nothing else; the existing test must still pass.");
    await turnFinished(kiln, wi);
    // Then the pull request is open, the function is extracted and the tests still pass
    const pr = forge.pulls.find((p) => p.repo === `${REPO.owner}/${REPO.name}`);
    expect(pr, "a pull request was opened").toBeDefined();
    const dir = checkout(forge, pr!.head);
    expect(readFileSync(join(dir, "src/cart.js"), "utf8")).toMatch(/export function lineTotal\(/);
    expect(execFileSync("node", ["--test"], { cwd: dir, encoding: "utf8" })).toMatch(/# fail 0/);
    // And a change nobody sees in a page gets no video request
    expect(kiln.runs.list({ workItemId: wi.id })).toHaveLength(1);
    await kiln.runs.releaseSession(wi.id);
  }, 900_000);

  it("fixes a small change a person can see, and the pull request links a video of it working", async () => {
    // Given a Simple factory on a repository whose Add to cart button adds two items per click
    const { kiln, forge } = liveFactory();
    // When a person files the bug
    const wi = await fileATask(kiln, "Add to cart adds two items", "On index.html, each click on Add to cart adds 2 to the cart count instead of 1. Fix it.");
    await turnFinished(kiln, wi);
    // Then the pull request is open with the fix
    const pr = forge.pulls.find((p) => p.repo === `${REPO.owner}/${REPO.name}`);
    expect(pr, "a pull request was opened").toBeDefined();
    const dir = checkout(forge, pr!.head);
    expect(readFileSync(join(dir, "index.html"), "utf8")).not.toMatch(/count \+= 2/);
    // And the run saved a video of the page working, and the pull request links it as evidence
    const videos = kiln.runs.list({ workItemId: wi.id }).flatMap((r) => r.artifacts).filter((a) => a.kind === "video");
    if (!videos.length && process.env.KILN_LIVE_DEBUG) for (const r of kiln.runs.list({ workItemId: wi.id })) console.error(r.summary, JSON.stringify(kiln.runs.events(r.id).filter((e) => e.type !== "reasoning").map((e) => [e.type, e.text?.slice(0, 300), e.type === "tool_call" ? JSON.stringify(e.data).slice(0, 400) : undefined]), null, 1));
    expect(videos.length, "the agent recorded a video").toBeGreaterThan(0);
    expect(videos[0]!.size ?? 0).toBeGreaterThan(1000);
    const body = forge.pulls.find((p) => p.number === pr!.number)!.body ?? "";
    expect(body).toMatch(/## Evidence/);
    expect(body).toMatch(/Video: \[/);
    // And the video is not committed to the repository
    expect(existsSync(join(dir, ".kiln"))).toBe(false);
    await kiln.runs.releaseSession(wi.id);
  }, 900_000);
});
