import { describe, expect, it } from "vitest";
import { clearReturnPath, loadReturnPath, RETURN_TTL_MS, returnLabel, safeReturnPath, saveReturnPath } from "./return-path";

function memory() {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
}

describe("safeReturnPath", () => {
  it("accepts same-site paths", () => {
    expect(safeReturnPath("/create")).toBe("/create");
    expect(safeReturnPath("/f/web/settings?tab=1#top")).toBe("/f/web/settings?tab=1#top");
  });

  it("refuses anything a browser could turn into another site", () => {
    const hostile = [
      null,
      undefined,
      "",
      "create",
      "https://evil.test",
      "javascript:alert(1)",
      "//evil.test",
      "/\\evil.test",
      "/\t/evil.test",
      "/\n/evil.test",
      "/\r/evil.test",
      "/%09/evil.test",
      "/%5Cevil.test",
      "/%5cevil.test",
      "/create\\..\\evil",
      "/f/web/\\evil.test",
      "/.//evil.test",
      "/..//evil.test",
      "/%2e//evil.test",
      "/%2E%2E//evil.test",
      "/x/..//evil.test",
      "/x/.././/evil.test",
      "/./create",
      "/create/..",
      "/ /evil.test",
    ];
    for (const bad of hostile) expect(safeReturnPath(bad), JSON.stringify(bad)).toBeNull();
  });

  it("only ever returns a single-slash path on this site", () => {
    // "/.%2f/evil.test" is not a dot segment to WHATWG URL parsing: it stays a path on this site.
    for (const v of ["/create", "/f/a.b/settings", "/runs?x=..", "/x/.y/z", "/.%2f/evil.test"]) {
      const out = safeReturnPath(v);
      expect(out, v).toBe(v);
      expect(new URL(out!, "https://kiln.example").origin).toBe("https://kiln.example");
      expect(out!.startsWith("//")).toBe(false);
    }
  });

  it("names the factory setup", () => {
    expect(returnLabel("/create")).toBe("Back to factory setup");
    expect(returnLabel("/f/web")).toBe("Back");
  });
});

describe("saved return path", () => {
  it("is offered for an hour, then dropped", () => {
    const s = memory();
    saveReturnPath(s, "/create", 0);
    expect(loadReturnPath(s, RETURN_TTL_MS)).toBe("/create");
    expect(loadReturnPath(s, RETURN_TTL_MS + 1)).toBeNull();
    expect(s.map.size).toBe(0);
  });

  it("is dropped when cleared, broken or unsafe", () => {
    const s = memory();
    saveReturnPath(s, "/create", 0);
    clearReturnPath(s);
    expect(loadReturnPath(s, 0)).toBeNull();
    s.setItem("kiln:integrations-return", "{nope");
    expect(loadReturnPath(s, 0)).toBeNull();
    s.setItem("kiln:integrations-return", JSON.stringify({ path: "/\t/evil.test", at: 0 }));
    expect(loadReturnPath(s, 0)).toBeNull();
  });
});
