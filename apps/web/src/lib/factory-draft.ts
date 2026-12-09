import { z } from "zod";

/**
 * What the create-factory wizard keeps while the person leaves it to connect an integration,
 * so the form is filled in again when they come back. Cleared once the factory is created.
 * The custom setup commands are never kept: they are free text that can hold tokens.
 */
const forge = z.enum(["github", "gitlab", "azure_devops", "bitbucket", "none"]);
export const FactoryDraftSchema = z.object({
  step: z.number().int().min(0),
  forge: forge.nullable(),
  repos: z.array(z.object({ owner: z.string(), name: z.string() })),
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

/**
 * One draft per person and team, so someone else signing in on the same browser does not get it.
 * Null when the person is unknown: then nothing is kept, rather than a draft others could see.
 */
export function draftKey(team: string | undefined, user: string | undefined): string | null {
  return user ? `${PREFIX}${user}:${team || "default"}` : null;
}

/** The step to come back to: never the last one, which runs the connection tests on the way in. */
export function restoreStep(step: number, steps: number): number {
  return Math.max(0, Math.min(step, steps - 2));
}

/** One setter per draft field, as the wizard's state hooks give them. */
export type DraftSetters = { [K in keyof FactoryDraft]: (value: FactoryDraft[K]) => void };

/** Puts a restored draft back into the wizard: every field, and the step it was left on. */
export function applyDraft(draft: FactoryDraft, set: DraftSetters, steps: number): void {
  for (const k of Object.keys(set) as (keyof FactoryDraft)[]) {
    const value = k === "step" ? restoreStep(draft.step, steps) : draft[k];
    (set[k] as (v: unknown) => void)(value);
  }
}

export function saveDraft(storage: DraftStorage, key: string, draft: FactoryDraft, now: number): void {
  try {
    storage.setItem(key, JSON.stringify({ savedAt: now, draft: FactoryDraftSchema.parse(draft) }));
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
