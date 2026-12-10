import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describe as explain, REPO, Stack } from "./stack";

/**
 * Kiln as it runs on a server, on this machine: the API process, real Claude Code agents in Docker sandboxes behind
 * the egress proxy, and a Simple factory made by the setup wizard. A person files a task through the API and gets a
 * pull request; a change they can see comes with a video and before and after screenshots.
 *
 * Run it with `pnpm test:stack`, which checks Docker, the runner image, the egress proxy and the model credentials.
 * Each run keeps its data, API log and evidence in `.data/stack-e2e/<time>/`.
 */
const live = process.env.KILN_LIVE_STACK === "1";
const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const TURN_MS = Number(process.env.KILN_STACK_TURN_MINUTES ?? 25) * 60_000;

/** A tiny shop with two real bugs: the cart total skips the first line, and Add to cart adds two. */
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
    '<head><meta charset="utf-8"><title>Shop</title></head>',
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

describe.skipIf(!live)("live stack: a Simple factory on the real API with Docker sandboxes", () => {
  const stack = new Stack(process.env.KILN_STACK_DIR ?? join(ROOT, ".data", "stack-e2e", new Date().toISOString().replace(/[:.]/g, "-")));

  beforeAll(async () => {
    await stack.start(APP);
    console.log(`Kiln is running at ${stack.url}; data, log and evidence in ${stack.dir}`);
  }, 180_000);

  afterAll(async () => {
    await stack.stop();
  });

  /** Files the task, waits for it to rest and returns it with its pull request; says what happened when there is none. */
  async function fileAndWait(title: string, body: string) {
    const filed = await stack.file(title, body);
    const task = await stack.settled(filed.id, TURN_MS);
    const pull = stack.pulls().find((p) => p.repo === `${REPO.owner}/${REPO.name}` && p.number === task.pr?.number);
    console.log(explain(task));
    return { task, pull, why: `${explain(task)}\n--- API log ---\n${stack.logTail()}` };
  }

  it(
    "fixes a small bug and opens the pull request",
    async () => {
      // Given a Simple factory on a repository whose cart total skips the first line
      // When a person files the bug through the API
      const { task, pull, why } = await fileAndWait(
        "Cart total skips the first item",
        "cartTotal in src/cart.js leaves out the first line of the cart. A cart with one line of 2 x 500 cents should cost 1000. Fix it and add a test.",
      );
      // Then the agent's run succeeded and the task waits for review with a pull request
      expect(
        task.runs.map((r) => r.status),
        why,
      ).toContain("succeeded");
      expect(task.state, why).toBe("handed_off");
      expect(task.pr, why).toBeDefined();
      expect(pull, why).toBeDefined();
      expect(pull!.head).toMatch(/^kiln\//);
      expect(pull!.state).toBe("open");
      // And the agent could run shell commands: the command guard answered from inside the sandbox
      const said = await stack.transcript(task.runs[0]!.id);
      expect(said).not.toMatch(/guard unreachable|No answer from the Kiln guard/i);
      expect(said, "the agent ran the tests").toMatch(/node --test|npm (run )?test/);
      // And the branch carries the fix and a test for it, and the tests pass
      const dir = stack.checkout(pull!.head, "bug");
      expect(readFileSync(join(dir, "src/cart.js"), "utf8")).not.toMatch(/let i = 1/);
      expect(readFileSync(join(dir, "src/cart.test.js"), "utf8")).toMatch(/1000/);
      expect(execFileSync("node", ["--test"], { cwd: dir, encoding: "utf8" })).toMatch(/^. fail 0$/m);
    },
    TURN_MS + 120_000,
  );

  it(
    "fixes a bug a person can see, and the pull request shows a video and before and after screenshots",
    async () => {
      // Given the same factory, on a page whose Add to cart button adds two items per click
      // When a person files the bug, saying nothing about evidence
      const { task, pull, why } = await fileAndWait(
        "Add to cart adds two items",
        "On index.html, each click on Add to cart adds 2 to the cart count instead of 1. Fix it.",
      );
      // Then the pull request is open with the fix
      expect(task.state, why).toBe("handed_off");
      expect(pull, why).toBeDefined();
      const dir = stack.checkout(pull!.head, "visible");
      expect(readFileSync(join(dir, "index.html"), "utf8")).toMatch(/count \+= 1|count\+\+|\+\+count/);
      // And a run saved a video of the page working, which the pull request links and Kiln serves
      const artifacts = task.runs.flatMap((r) => r.artifacts ?? []);
      const videos = artifacts.filter((a): a is typeof a & { key: string } => a.kind === "video" && Boolean(a.key));
      expect.soft(videos.length, `no video artifact\n${why}`).toBeGreaterThan(0);
      expect.soft(pull!.body, "the pull request has an Evidence section").toMatch(/## Evidence/);
      for (const v of videos) {
        expect.soft(pull!.body, `the pull request links ${v.key}`).toContain(`/files/${v.key}`);
        const served = await stack.evidence(v.key);
        expect.soft(served.status, `${v.key} is served`).toBe(200);
        expect.soft(served.bytes, `${v.key} is not empty`).toBeGreaterThan(1000);
      }
      // And screenshots of the page before and after the fix, which the review page pairs by name
      const images = artifacts.filter((a) => a.kind === "image").map((a) => (a.key ?? "").split("/").pop()!.toLowerCase());
      expect
        .soft(
          images.some((n) => n.includes("before")),
          `no before screenshot among: ${images.join(", ") || "none"}`,
        )
        .toBe(true);
      expect
        .soft(
          images.some((n) => n.includes("after")),
          `no after screenshot among: ${images.join(", ") || "none"}`,
        )
        .toBe(true);
    },
    TURN_MS + 120_000,
  );
});
