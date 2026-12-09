import { describe, expect, it } from "vitest";
import { clearDraft, draftKey, DRAFT_TTL_MS, loadDraft, saveDraft, type DraftStorage, type FactoryDraft } from "./factory-draft";

function memory(): DraftStorage & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => void map.set(k, v), removeItem: (k) => void map.delete(k) };
}

const draft: FactoryDraft = {
  step: 3,
  forge: "github",
  repos: [{ owner: "acme", name: "web" }],
  setup: "",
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
    const key = draftKey("team-a");
    saveDraft(s, key, draft, 1_000);
    expect(loadDraft(s, key, 2_000)).toEqual(draft);
  });

  it("keeps one draft per team", () => {
    const s = memory();
    saveDraft(s, draftKey("team-a"), draft, 0);
    expect(loadDraft(s, draftKey("team-b"), 0)).toBeNull();
    expect(draftKey(undefined)).toBe("kiln:create-factory-draft:default");
  });

  it("drops a cleared, stale or broken draft", () => {
    const s = memory();
    const key = draftKey("t");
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
