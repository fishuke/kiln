import { filterSpecFor } from "@kiln/schema";
import { describe, expect, it } from "vitest";
import { inlineFilterKeys, PROVIDERS } from "./catalog";

describe("jira trigger filters", () => {
  const jira = PROVIDERS.find((p) => p.id === "jira")!;

  it("offers a Teams filter on every event, under More filters", () => {
    for (const e of jira.events) expect(e.filters.find((f) => f.key === "team_names")).toMatchObject({ label: "Teams", picker: "free" });
    expect(inlineFilterKeys("jira")).not.toContain("team_names");
  });

  it("only offers keys the schema accepts", () => {
    for (const e of jira.events) for (const f of e.filters) expect(filterSpecFor("jira", e.id)?.[f.key], `${e.id}.${f.key}`).toBe(f.kind);
  });
});
