import { describe, expect, it } from "vitest";
import { eventDef } from "./catalog";
import { scopeHint, scopeSuggestions } from "./scopes";

const field = (provider: string, event: string, key: string) => eventDef(provider, event)!.filters.find((f) => f.key === key)!;
const jira = { tracker: "jira", scopes: [{ id: "FIN", name: "Finlife" }, { id: "KIL", name: "KIL" }] };
const linear = { tracker: "linear", scopes: [{ id: "team-1", name: "Acme" }] };

describe("tracker scopes in trigger pickers", () => {
  it("offers Jira projects by name and stores the key", () => {
    expect(scopeSuggestions("jira", field("jira", "issue_labeled", "project_keys"), jira)).toEqual([
      { value: "FIN", label: "Finlife (FIN)" },
      { value: "KIL", label: "KIL" },
    ]);
  });

  it("offers Linear teams by name", () => {
    expect(scopeSuggestions("linear", field("linear", "issue_created", "team_ids"), linear)).toEqual([{ value: "Acme", label: "Acme" }]);
  });

  it("offers nothing from another tracker, for another field, or with no tracker", () => {
    expect(scopeSuggestions("jira", field("jira", "issue_labeled", "project_keys"), linear)).toEqual([]);
    expect(scopeSuggestions("jira", field("jira", "issue_labeled", "labels"), jira)).toEqual([]);
    expect(scopeSuggestions("linear", field("linear", "issue_created", "project_ids"), linear)).toEqual([]);
    expect(scopeSuggestions("jira", field("jira", "issue_labeled", "project_keys"), undefined)).toEqual([]);
  });

  it("tells a person to type a Jira project key when nothing is listed", () => {
    expect(scopeHint("jira", field("jira", "issue_labeled", "project_keys"))).toMatch(/project key/);
    expect(scopeHint("jira", field("jira", "issue_labeled", "labels"))).toBeUndefined();
  });
});
