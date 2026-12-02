import { describe, expect, it } from "vitest";
import { repoTags, routeSession, type RoutableRepo } from "./session-routing";

const repos: RoutableRepo[] = [
  { key: "acme/api", name: "api", routing: { labels: ["backend"], keywords: ["graphql"], teams: ["API"] } },
  { key: "acme/web", name: "web", routing: { labels: ["frontend"], projects: ["Storefront"] } },
  { key: "acme/docs", name: "docs" },
];
const issue = (over: Partial<Parameters<typeof routeSession>[0]> = {}) => ({ title: "Fix it", description: "", labels: [], ...over });

describe("session routing in Atlas's order (ADR-021)", () => {
  it("reads repository tags with an optional base branch", () => {
    expect(repoTags("Do it [repo=api#release] and repos=web,docs")).toEqual([{ repo: "api", branch: "release" }, { repo: "web" }, { repo: "docs" }]);
  });

  it("takes the description tag first, with its base branch", () => {
    expect(routeSession(issue({ description: "[repo=acme/web#next]", labels: ["backend"] }), repos)).toEqual({ method: "description-tag", repos: [{ key: "acme/web", base: "next" }] });
  });

  it("then labels, then keywords in the title and description", () => {
    expect(routeSession(issue({ labels: ["Backend"] }), repos).repos).toEqual([{ key: "acme/api" }]);
    expect(routeSession(issue({ description: "the graphql schema and the web page" }), repos)).toEqual({ method: "content-keyword", repos: [{ key: "acme/api" }, { key: "acme/web" }] });
  });

  it("then the project, the team, a repository without rules", () => {
    expect(routeSession(issue({ project: "Storefront" }), repos).repos).toEqual([{ key: "acme/web" }]);
    expect(routeSession(issue({ team: "API" }), repos).repos).toEqual([{ key: "acme/api" }]);
    expect(routeSession(issue(), repos)).toEqual({ method: "catch-all", repos: [{ key: "acme/docs" }] });
  });

  it("is unclear when nothing matches and every repository has rules", () => {
    expect(routeSession(issue(), repos.slice(0, 2))).toEqual({ method: "unclear", repos: [] });
    expect(routeSession(issue(), repos.slice(0, 1))).toEqual({ method: "only", repos: [{ key: "acme/api" }] });
  });

  it("bases a sub-issue on its parent's branch", () => {
    expect(routeSession(issue({ team: "API", parentBranch: "eng-1-parent" }), repos).repos).toEqual([{ key: "acme/api", base: "eng-1-parent" }]);
  });
});
