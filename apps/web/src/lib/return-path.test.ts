import { describe, expect, it } from "vitest";
import { returnLabel, safeReturnPath } from "./return-path";

describe("safeReturnPath", () => {
  it("accepts same-site paths only", () => {
    expect(safeReturnPath("/create")).toBe("/create");
    expect(safeReturnPath("/f/web/settings?tab=1")).toBe("/f/web/settings?tab=1");
    for (const bad of [null, undefined, "", "create", "https://evil.test", "//evil.test", "/\\evil.test"]) expect(safeReturnPath(bad)).toBeNull();
  });

  it("names the factory setup", () => {
    expect(returnLabel("/create")).toBe("Back to factory setup");
    expect(returnLabel("/f/web")).toBe("Back");
  });
});
