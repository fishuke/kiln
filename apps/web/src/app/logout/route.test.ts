import { NextRequest } from "next/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const { GET } = await import("./route");

describe("GET /logout", () => {
  it("tells the login page that this was a sign-out, so it clears drafts", async () => {
    const res = await GET(new NextRequest("http://kiln.test/logout?next=/create"));
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe("/login");
    expect(to.searchParams.get("signed_out")).toBe("1");
    expect(to.searchParams.get("next")).toBe("/create");
  });
});
