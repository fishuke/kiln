import { describe, expect, it } from "vitest";
import { clearReturnPath, loadReturnPath, RETURN_KEY, RETURN_TTL_MS, returnForVisit, returnLabel, safeReturnPath, saveReturnPath } from "./return-path";

function memory() {
  const map = new Map<string, string>();
  return { map, getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
}

describe("safeReturnPath", () => {
  it("accepts only the factory wizard", () => {
    expect(safeReturnPath("/create")).toBe("/create");
    expect(safeReturnPath("/create?step=2#top")).toBe("/create?step=2#top");
    for (const other of ["/logout", "/login?next=/x", "/f/web/settings", "/created", "/create/../logout", "/runs"]) expect(safeReturnPath(other), other).toBeNull();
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
    for (const v of ["/create", "/create?x=..", "/create#a"]) {
      const out = safeReturnPath(v);
      expect(out, v).toBe(v);
      expect(new URL(out!, "https://kiln.example").origin).toBe("https://kiln.example");
      expect(out!.startsWith("//")).toBe(false);
    }
  });

  it("refuses other same-site paths too, such as /.%2f/evil.test", () => {
    expect(safeReturnPath("/.%2f/evil.test")).toBeNull();
  });

  it("names the factory setup", () => {
    expect(returnLabel("/create")).toBe("Back to factory setup");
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

describe("returnForVisit", () => {
  const q = (s: string) => new URLSearchParams(s);
  it("saves ?return= and offers it after the OAuth round trip", () => {
    const s = memory();
    expect(returnForVisit(q("connect=github&return=/create"), s, 0)).toBe("/create");
    expect(returnForVisit(q("provider=github&connected=1"), s, 1000)).toBe("/create");
  });

  it("drops it on any other visit, so a later connect does not jump to the wizard", () => {
    const s = memory();
    returnForVisit(q("return=/create"), s, 0);
    expect(returnForVisit(q(""), s, 1000)).toBeNull();
    expect(s.map.has(RETURN_KEY)).toBe(false);
    expect(returnForVisit(q("provider=github&connected=1"), s, 2000)).toBeNull();
  });

  it("ignores a return path other than the wizard", () => {
    const s = memory();
    expect(returnForVisit(q("return=/logout"), s, 0)).toBeNull();
    expect(s.map.size).toBe(0);
  });
});
