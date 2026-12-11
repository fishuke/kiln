import { describe, expect, it } from "vitest";
import { studioContextEnabled, studioShown } from "./flag";

describe("studioContextEnabled", () => {
  it("is on only for KILN_STUDIO_CONTEXT=1", () => {
    expect(studioContextEnabled({ KILN_STUDIO_CONTEXT: "1" })).toBe(true);
    expect(studioContextEnabled({})).toBe(false);
    expect(studioContextEnabled({ KILN_STUDIO_CONTEXT: "true" })).toBe(false);
    expect(studioContextEnabled({ KILN_STUDIO_CONTEXT: "0" })).toBe(false);
  });
});

describe("studioShown", () => {
  it("is on only when the server says Studio runs, or with the development fake", () => {
    expect(studioShown({ features: { studio: true } }, false)).toBe(true);
    expect(studioShown({ features: { studio: false } }, false)).toBe(false);
    expect(studioShown({}, false)).toBe(false);
    expect(studioShown(undefined, false)).toBe(false);
    expect(studioShown(undefined, true)).toBe(true);
  });
});
