import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { loadTree, validateTree } from "@kiln/definitions";
import { describe, expect, it } from "vitest";

const TEMPLATES = fileURLToPath(new URL("../../../factories/templates/", import.meta.url));

describe("factory templates", () => {
  for (const name of readdirSync(TEMPLATES)) {
    it(`${name} validates`, () => {
      const result = validateTree(loadTree(`${TEMPLATES}${name}`));
      expect(result.ok ? [] : result.errors).toEqual([]);
    });
  }

  it("the CVE factory polls Dependabot alerts on a schedule and fixes a repository's alerts in one pull request", () => {
    const tree = loadTree(`${TEMPLATES}cve`);
    const parsed = validateTree(tree).parsed;
    expect(parsed.factory?.alias).toBe("cve");
    expect(tree["automations/alert-poll/automation.md"]).toMatch(/provider: schedule[\s\S]*dependabot\/alerts/);
    expect(tree["skills/cve-fixing/SKILL.md"]).toMatch(/One repository, one run, one branch, one pull request/);
  });
});
