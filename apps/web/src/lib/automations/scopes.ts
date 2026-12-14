import type { FilterField } from "./catalog";

/** What `GET /api/v1/tracker/scopes` answers: Jira projects (`id` is the key) or Linear teams. */
export type TrackerScopes = { tracker: string; scopes: { id: string; name: string }[] };

const isJiraProjects = (provider: string, field: FilterField) => provider === "jira" && field.key === "project_keys";
const isLinearTeams = (provider: string, field: FilterField) => provider === "linear" && field.key === "team_ids";

/**
 * Picker suggestions the connected tracker gives a filter. Jira triggers match on the project key,
 * so the key is the value and the name only a label. Linear team names resolve to ids on apply.
 */
export function scopeSuggestions(provider: string, field: FilterField, tracker: TrackerScopes | undefined): { value: string; label: string }[] {
  if (!tracker || tracker.tracker !== provider) return [];
  if (isJiraProjects(provider, field)) return tracker.scopes.map((s) => ({ value: s.id, label: s.name === s.id ? s.id : `${s.name} (${s.id})` }));
  if (isLinearTeams(provider, field)) return tracker.scopes.map((s) => ({ value: s.name, label: s.name }));
  return [];
}

/** What an empty picker says, when the field needs more than "type a value". */
export function scopeHint(provider: string, field: FilterField): string | undefined {
  return isJiraProjects(provider, field) ? "No projects listed. Type a project key (FIN, not the project name) and press Enter." : undefined;
}
