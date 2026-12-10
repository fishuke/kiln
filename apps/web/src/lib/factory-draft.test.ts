import { describe, expect, it } from "vitest";
import { applyDraft, clearAllDrafts, clearDraft, draftKey, DRAFT_TTL_MS, loadDraft, restoreStep, saveDraft, type DraftSetters, type DraftStorage, type FactoryDraft } from "./factory-draft";

function memory(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

const draft: FactoryDraft = {
  step: 3,
  forge: "github",
  repos: [{ owner: "acme", name: "web" }],
  name: "Web",
  alias: "web",
  aliasTouched: false,
  description: "The storefront",
  avatarKey: "",
  flow: "advanced",
  agents: ["triage", "implement"],
  chat: [{ type: "slack", channels: ["C1"] }],
  tracker: { type: "jira", keys: ["WEB"] },
  selfImprovement: false,
  preset: "cost",
  models: { implement: "claude-sonnet-5-5" },
  automations: ["ci-failures"],
  enableLearning: false,
  firstTask: "Fix the footer",
};

describe("factory draft", () => {
  it("keeps the form across a visit to the integrations page", () => {
    const s = memory();
    const key = draftKey("team-a", "u1")!;
    saveDraft(s, key, draft, 1_000);
    expect(loadDraft(s, key, 2_000)).toEqual(draft);
  });

  it("keeps one draft per person and team", () => {
    const s = memory();
    saveDraft(s, draftKey("team-a", "u1")!, draft, 0);
    expect(loadDraft(s, draftKey("team-b", "u1")!, 0)).toBeNull();
    expect(loadDraft(s, draftKey("team-a", "u2")!, 0)).toBeNull();
    expect(draftKey("team-a", undefined)).toBeNull();
    expect(draftKey(undefined, "u1")).toBe("kiln:create-factory-draft:u1:default");
  });

  it("never keeps the custom setup commands, which can hold tokens", () => {
    const s = memory();
    const key = draftKey("t", "u1")!;
    const withSetup = { ...draft, setup: "GITHUB_TOKEN=ghp_secret npm ci" } as FactoryDraft;
    saveDraft(s, key, withSetup, 0);
    expect(s.map.get(key)).not.toContain("ghp_secret");
    expect(loadDraft(s, key, 0)).not.toHaveProperty("setup");
  });

  it("restores every field into the wizard", () => {
    const got: Partial<FactoryDraft> = {};
    const set = Object.fromEntries(Object.keys(draft).map((k) => [k, (v: unknown) => void Object.assign(got, { [k]: v })])) as unknown as DraftSetters;
    applyDraft({ ...draft, step: 8 }, set, 9);
    expect(got).toEqual({ ...draft, step: 7 });
  });

  it("clears every draft at sign-out and leaves other settings", () => {
    const map = new Map<string, string>([[draftKey("a", "u1")!, "{}"], [draftKey("b", "u2")!, "{}"], ["kiln-sidebar-collapsed", "1"]]);
    clearAllDrafts({ get length() { return map.size; }, key: (i) => [...map.keys()][i] ?? null, removeItem: (k) => void map.delete(k) });
    expect([...map.keys()]).toEqual(["kiln-sidebar-collapsed"]);
  });

  it("comes back to the step the person left, short of the connection tests", () => {
    expect(restoreStep(3, 9)).toBe(3);
    expect(restoreStep(8, 9)).toBe(7);
    expect(restoreStep(-1, 9)).toBe(0);
  });

  it("drops a cleared, stale or broken draft", () => {
    const s = memory();
    const key = draftKey("t", "u1")!;
    saveDraft(s, key, draft, 0);
    clearDraft(s, key);
    expect(loadDraft(s, key, 0)).toBeNull();

    saveDraft(s, key, draft, 0);
    expect(loadDraft(s, key, DRAFT_TTL_MS + 1)).toBeNull();
    expect(s.map.has(key)).toBe(false);

    s.setItem(key, "{not json");
    expect(loadDraft(s, key, 0)).toBeNull();
    s.setItem(key, JSON.stringify({ savedAt: 0, draft: { ...draft, forge: "svn" } }));
    expect(loadDraft(s, key, 0)).toBeNull();
  });

  it("survives storage that throws", () => {
    const broken: DraftStorage = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("full"); }, removeItem: () => { throw new Error("blocked"); } };
    expect(() => saveDraft(broken, "k", draft, 0)).not.toThrow();
    expect(loadDraft(broken, "k", 0)).toBeNull();
  });
});
