import { describe, expect, it } from "vitest";
import { questionWaitMinutes } from "./config";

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
