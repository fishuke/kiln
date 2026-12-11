import { describe, expect, it } from "vitest";
import { defaultMcps, questionWaitMinutes, restartResumes } from "./config";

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
