import { describe, expect, it } from "vitest";
import { defaultMcps, jiraActivityFromEnv, questionWaitMinutes, restartResumes } from "./config";

describe("KILN_QUESTION_WAIT_MINUTES", () => {
  it("keeps the default when unset or empty, and takes whole minutes from 1", () => {
    expect(questionWaitMinutes(undefined)).toBeUndefined();
    expect(questionWaitMinutes("")).toBeUndefined();
    expect(questionWaitMinutes("1")).toBe(1);
    expect(questionWaitMinutes("90")).toBe(90);
  });

  it("refuses anything else with a clear message instead of dropping it", () => {
    for (const bad of ["0", "abc", "1.5", "-1", " 3", "1e1"]) expect(() => questionWaitMinutes(bad)).toThrow(/KILN_QUESTION_WAIT_MINUTES must be a whole number of minutes, 1 or more/);
  });
});

describe("KILN_RESTART_RESUMES", () => {
  it("keeps the default when unset or empty, and takes a whole number from 0", () => {
    expect(restartResumes(undefined)).toBeUndefined();
    expect(restartResumes("")).toBeUndefined();
    expect(restartResumes("0")).toBe(0);
    expect(restartResumes("3")).toBe(3);
  });

  it("refuses anything else with a clear message instead of dropping it", () => {
    for (const bad of ["abc", "1.5", "-1", "0x10", "1e1", " 3", " "]) expect(() => restartResumes(bad)).toThrow(/KILN_RESTART_RESUMES must be a whole number, 0 or more/);
  });
});

describe("KILN_DEFAULT_MCPS", () => {
  it("lists built-in servers, and stops startup on a name that is not one", () => {
    expect(defaultMcps(undefined)).toBeUndefined();
    expect(defaultMcps(" ")).toBeUndefined();
    expect(defaultMcps("grafana, jira,grafana")).toEqual(["grafana", "jira"]);
    expect(() => defaultMcps("grafana,datadog")).toThrow(/KILN_DEFAULT_MCPS lists built-in MCP servers/);
  });
});

describe("Jira polling credentials", () => {
  const at = new Date("2026-10-20T09:00:00Z");
  const asked = async (env: Record<string, string>, connection?: { cloudId?: unknown; accessToken?: string }) => {
    const seen: { url: string; authorization: string; jql: string }[] = [];
    const doFetch = (async (url: string, init: RequestInit = {}) => {
      seen.push({ url, authorization: (init.headers as Record<string, string>).authorization!, jql: JSON.parse(String(init.body)).jql });
      return new Response(JSON.stringify({ issues: [] }), { status: 200 });
    }) as typeof fetch;
    await jiraActivityFromEnv(env, connection, doFetch)?.issuesUpdatedSince(at, at);
    return seen[0];
  };

  it("uses the site with an API token first: Basic with an email, Bearer without", async () => {
    const site = { JIRA_BASE_URL: "https://acme.atlassian.net", JIRA_API_TOKEN: "tok", JIRA_CLOUD_ID: "c1", JIRA_ACCESS_TOKEN: "at" };
    expect(await asked(site)).toMatchObject({ url: "https://acme.atlassian.net/rest/api/3/search/jql", authorization: "Bearer tok" });
    expect((await asked({ ...site, JIRA_EMAIL: "bot@acme.test" }))?.authorization).toBe(`Basic ${Buffer.from("bot@acme.test:tok").toString("base64")}`);
  });

  it("falls back to the gateway with an access token, then to the Jira connection", async () => {
    expect(await asked({ JIRA_CLOUD_ID: "c1", JIRA_ACCESS_TOKEN: "at" })).toMatchObject({ url: "https://api.atlassian.com/ex/jira/c1/rest/api/3/search/jql", authorization: "Bearer at" });
    expect(await asked({}, { cloudId: "c2", accessToken: "oauth" })).toMatchObject({ url: "https://api.atlassian.com/ex/jira/c2/rest/api/3/search/jql", authorization: "Bearer oauth" });
    expect(jiraActivityFromEnv({})).toBeUndefined();
    expect(jiraActivityFromEnv({}, { cloudId: "c2" })).toBeUndefined();
  });

  it("narrows the poll to KILN_JIRA_POLL_PROJECTS", async () => {
    expect((await asked({ JIRA_CLOUD_ID: "c1", JIRA_ACCESS_TOKEN: "at", KILN_JIRA_POLL_PROJECTS: "ENG, OPS" }))?.jql).toBe('project in ("ENG", "OPS") AND updated >= -2m ORDER BY updated ASC');
  });
});
