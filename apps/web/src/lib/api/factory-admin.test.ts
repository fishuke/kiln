import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
const api = { connections: vi.fn(), integrations: vi.fn() };
vi.mock("@/lib/kiln", () => ({ api, safe: async <T>(fn: () => Promise<T>, fallback: T) => fn().catch(() => fallback) }));

const { listConnections } = await import("./factory-admin");

describe("listConnections", () => {
  it("counts providers configured on the server as connected", async () => {
    api.connections.mockResolvedValue([
      { provider: "github", label: "GitHub", connection: { status: "connected", account: { name: "acme" } } },
      { provider: "slack", label: "Slack", connection: { status: "error" } },
    ]);
    api.integrations.mockResolvedValue({ forge: "github", tracker: "jira", chat: "none", preview: "none" });
    expect(await listConnections()).toEqual([
      { id: "github", provider: "github", name: "GitHub", account: "acme", status: "connected" },
      { id: "jira", provider: "jira", name: "jira", account: "Configured on server", status: "connected", env: true },
    ]);
  });

  it("skips the test doubles a development server runs with", async () => {
    api.connections.mockResolvedValue([]);
    api.integrations.mockResolvedValue({ forge: "fake", tracker: "fake", chat: "none", preview: "none" });
    expect(await listConnections()).toEqual([]);
  });
});
