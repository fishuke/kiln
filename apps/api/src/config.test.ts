import { describe, expect, it } from "vitest";
import { restartResumes } from "./config";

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
