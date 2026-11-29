import { FakeForge } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { createTestKiln, sampleTree, waitFor } from "./testing";

/** A fake forge that answers to the name "gitlab", as the GitLab adapter does. */
function fakeGitLab() {
  const forge = new FakeForge();
  Object.defineProperty(forge, "name", { value: "gitlab" });
  forge.createRepo({ owner: "acme", name: "web" }, { "README.md": "# web\n", "package.json": '{ "name": "web" }\n' });
  return forge;
}

describe("a factory whose repository is on GitLab", { timeout: 60_000 }, () => {
  it("clones from GitLab and opens its merge request there, not on the default forge", async () => {
    const gitlab = fakeGitLab();
    const tree = sampleTree();
    tree["factory.yaml"] = tree["factory.yaml"]!.replace("- { owner: acme, name: web }", "- { forge: gitlab, owner: acme, name: web }");
    const { kiln, forge } = createTestKiln({ tree, repo: "other/unused", preview: false, adapters: { forges: { gitlab } } });

    const wi = await kiln.workflow.create({ factory: "webapp", title: "Add a footer link", body: "", source: { provider: "api" }, requester: "a@acme.test" });
    void kiln.workflow.advance(wi.id);
    const done = await waitFor(kiln, wi.id, ["handed_off"], 45_000);

    expect(done.pr).toBeDefined();
    expect(gitlab.pulls).toHaveLength(1);
    expect(gitlab.pulls[0]).toMatchObject({ repo: "acme/web", head: done.branch });
    expect(gitlab.pulls[0]!.labels).toContain("factory:webapp");
    expect(forge.pulls).toEqual([]);
  });
});
