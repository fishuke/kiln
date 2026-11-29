import { describe, expect, it } from "vitest";
import { createTestKiln, waitFor } from "./testing";
import type { Source } from "./types";

async function prBodyFor(source: Source) {
  const { kiln, forge } = createTestKiln({ preview: false });
  const wi = await kiln.workflow.create({ factory: "webapp", title: "Fix the checkout button", body: "It is misaligned", source, requester: "po@acme.test" });
  void kiln.workflow.advance(wi.id);
  const done = await waitFor(kiln, wi.id, ["handed_off"]);
  return (await forge.getPullRequest({ owner: "acme", name: "web" }, done.pr!.number))!.body;
}

describe("a pull request for work that started from a GitHub issue", { timeout: 60_000 }, () => {
  it("closes the issue when it merges, in the same repository", async () => {
    const body = await prBodyFor({ provider: "github", repo: "acme/web", number: 7, url: "https://github.com/acme/web/issues/7" });
    expect(body).toMatch(/^Closes #7$/m);
    expect(body).toContain("Source: https://github.com/acme/web/issues/7");
  });

  it("names the repository when the issue lives in another one", async () => {
    const body = await prBodyFor({ provider: "github", repo: "acme/roadmap", number: 3, url: "https://github.com/acme/roadmap/issues/3" });
    expect(body).toMatch(/^Closes acme\/roadmap#3$/m);
  });

  it("does not close anything when the work started from a pull request or elsewhere", async () => {
    expect(await prBodyFor({ provider: "github", repo: "acme/web", number: 9, url: "https://github.com/acme/web/pull/9" })).not.toMatch(/Closes/);
    expect(await prBodyFor({ provider: "api" })).not.toMatch(/Closes/);
  });
});
