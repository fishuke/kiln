/**
 * Which repositories a session works in (ADR-021), in Cyrus's routing order: a `[repo=name#branch]` tag in the
 * description, then the issue's labels, then keywords in the title and description, then the project, then the team,
 * then a repository without routing rules. When none of these picks one, the agent asks.
 */

export type RoutableRepo = { key: string; name: string; routing?: { labels?: string[]; keywords?: string[]; projects?: string[]; teams?: string[] } };
export type RoutedRepo = { key: string; base?: string };
export type Routing = { method: "description-tag" | "label" | "content-keyword" | "project" | "team" | "catch-all" | "only" | "unclear"; repos: RoutedRepo[] };
export type RoutableIssue = { title: string; description: string; labels: string[]; project?: string; team?: string; parentBranch?: string };

const lower = (xs?: string[]) => (xs ?? []).map((x) => x.toLowerCase());

/** `[repo=a#branch]`, `repo=a,b#branch` and `repos=a,b` in a description. */
export function repoTags(text: string): { repo: string; branch?: string }[] {
  const out: { repo: string; branch?: string }[] = [];
  for (const m of text.matchAll(/\[?\brepos?=([\w./#,-]+)\]?/gi))
    for (const part of m[1]!.split(",")) {
      const [repo, branch] = part.trim().split("#");
      if (repo && !out.some((t) => t.repo === repo)) out.push(branch ? { repo, branch } : { repo });
    }
  return out;
}

const mentions = (haystack: string, word: string) => {
  const w = word.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return word.length > 1 && new RegExp(`(^|[^a-z0-9_-])${w}([^a-z0-9_-]|$)`).test(haystack);
};

/** Branch names that are safe in a shell command; others are dropped. */
const safeBranch = (b?: string) => (b && /^[\w][\w./-]*$/.test(b) && !b.includes("..") ? b : undefined);

export function routeSession(input: RoutableIssue, repos: RoutableRepo[]): Routing {
  const issue = { ...input, parentBranch: safeBranch(input.parentBranch) };
  const withParent = (method: Routing["method"], picked: RoutableRepo[]): Routing => ({
    method,
    repos: picked.map((r) => (issue.parentBranch ? { key: r.key, base: issue.parentBranch } : { key: r.key })),
  });
  const tags = repoTags(issue.description);
  const tagged = tags.flatMap((t) => {
    const repo = repos.find((r) => r.key.toLowerCase() === t.repo.toLowerCase() || r.name.toLowerCase() === t.repo.toLowerCase());
    const base = safeBranch(t.branch) ?? issue.parentBranch;
    return repo ? [{ key: repo.key, ...(base ? { base } : {}) }] : [];
  });
  if (tagged.length) return { method: "description-tag", repos: tagged.filter((r, i) => tagged.findIndex((x) => x.key === r.key) === i) };
  const labels = lower(issue.labels);
  const byLabel = repos.filter((r) => lower(r.routing?.labels).some((l) => labels.includes(l)));
  if (byLabel.length) return withParent("label", byLabel);
  const haystack = `${issue.title}\n${issue.description}`.toLowerCase();
  const byContent = repos.filter((r) => [...(r.routing?.keywords ?? []), r.name, ...(r.routing?.labels ?? [])].some((k) => mentions(haystack, k)));
  if (byContent.length) return withParent("content-keyword", byContent);
  const byProject = issue.project ? repos.find((r) => lower(r.routing?.projects).includes(issue.project!.toLowerCase())) : undefined;
  if (byProject) return withParent("project", [byProject]);
  const byTeam = issue.team ? repos.find((r) => lower(r.routing?.teams).includes(issue.team!.toLowerCase())) : undefined;
  if (byTeam) return withParent("team", [byTeam]);
  const ruleless = repos.find((r) => !r.routing?.labels?.length && !r.routing?.projects?.length && !r.routing?.teams?.length);
  if (ruleless) return withParent("catch-all", [ruleless]);
  if (repos.length === 1) return withParent("only", repos);
  return { method: "unclear", repos: [] };
}
