// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { draftKey } from "@/lib/factory-draft";
import { RETURN_KEY } from "@/lib/return-path";
import { ClearBrowserDrafts } from "./clear-browser-drafts";

describe("ClearBrowserDrafts", () => {
  it("drops factory drafts and the return path, and keeps other settings", () => {
    localStorage.setItem(draftKey("t", "u1")!, "{}");
    localStorage.setItem("kiln-sidebar-collapsed", "1");
    sessionStorage.setItem(RETURN_KEY, "{}");
    render(<ClearBrowserDrafts />);
    expect(localStorage.getItem(draftKey("t", "u1")!)).toBeNull();
    expect(localStorage.getItem("kiln-sidebar-collapsed")).toBe("1");
    expect(sessionStorage.getItem(RETURN_KEY)).toBeNull();
  });
});
