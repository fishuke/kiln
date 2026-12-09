import { z } from "zod";

/**
 * What the create-factory wizard keeps while the person leaves it to connect an integration,
 * so the form is filled in again when they come back. Cleared once the factory is created.
 */
const forge = z.enum(["github", "gitlab", "azure_devops", "bitbucket", "none"]);
export const FactoryDraftSchema = z.object({
  step: z.number().int().min(0),
  forge: forge.nullable(),
  repos: z.array(z.object({ owner: z.string(), name: z.string() })),
  setup: z.string(),
  name: z.string(),
  alias: z.string(),
  aliasTouched: z.boolean(),
  description: z.string(),
  avatarKey: z.string(),
  flow: z.enum(["simple", "advanced"]),
  agents: z.array(z.enum(["triage", "spec", "implement", "review"])),
  chat: z.array(z.object({ type: z.enum(["slack", "microsoft-teams", "discord"]), channels: z.array(z.string()) })),
  tracker: z.object({ type: z.enum(["linear", "jira"]), keys: z.array(z.string()) }).nullable(),
  selfImprovement: z.boolean(),
  preset: z.enum(["quality", "cost"]),
  models: z.record(z.string(), z.string()),
  automations: z.array(z.string()).nullable(),
  enableLearning: z.boolean(),
  firstTask: z.string(),
});
export type FactoryDraft = z.infer<typeof FactoryDraftSchema>;

/** A draft older than this is dropped: it belongs to a setup the person walked away from. */
export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

const Stored = z.object({ savedAt: z.number(), draft: FactoryDraftSchema });

/** Minimal Storage, so tests can pass a Map-backed one. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

const PREFIX = "kiln:create-factory-draft:";

/** One draft per person and team, so someone else signing in on the same browser does not get it. */
export function draftKey(team: string | undefined, user: string | undefined): string {
  return `${PREFIX}${user || "anonymous"}:${team || "default"}`;
}

/** Drops `user:token@` from URLs, so a clone command with a token is not kept in browser storage. */
export function stripCredentials(text: string): string {
  return text.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1");
}

/** The step to come back to: never the last one, which runs the connection tests on the way in. */
export function restoreStep(step: number, steps: number): number {
  return Math.max(0, Math.min(step, steps - 2));
}

export function saveDraft(storage: DraftStorage, key: string, draft: FactoryDraft, now: number): void {
  try {
    storage.setItem(key, JSON.stringify({ savedAt: now, draft: { ...draft, setup: stripCredentials(draft.setup) } }));
  } catch {
    // Storage full or blocked: the form still works, it just isn't kept.
  }
}

/** The saved draft, or null when there is none, it is too old or it no longer parses. */
export function loadDraft(storage: DraftStorage, key: string, now: number): FactoryDraft | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    json = null;
  }
  const parsed = Stored.safeParse(json);
  if (!parsed.success || now - parsed.data.savedAt > DRAFT_TTL_MS) {
    clearDraft(storage, key);
    return null;
  }
  return parsed.data.draft;
}

export function clearDraft(storage: DraftStorage, key: string): void {
  try {
    storage.removeItem(key);
  } catch {
    // Nothing to do.
  }
}

/** Removes every saved draft in this browser (at sign-out). */
export function clearAllDrafts(storage: Pick<Storage, "length" | "key" | "removeItem">): void {
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k?.startsWith(PREFIX)) keys.push(k);
    }
    for (const k of keys) storage.removeItem(k);
  } catch {
    // Nothing to do.
  }
}
