import { describe, expect, it } from "vitest";
import { HttpGitHubActivity, type HttpGitHubAppAuth } from "./github";

const NOW = Date.parse("2026-10-20T09:00:00Z");
const repo = { owner: "Acme", name: "web" };
const app = { installedOn: async () => "1", tokenForOwner: async () => "t" } as unknown as HttpGitHubAppAuth;
const activity = (status: number, headers: Record<string, string>) =>
  new HttpGitHubActivity({ apps: () => [app], now: () => NOW, fetch: (async () => new Response(status === 304 ? null : "[]", { status, headers })) as typeof fetch });

describe("GitHub activity rate limit (#95)", () => {
  const headers = { "x-ratelimit-limit": "5000", "x-ratelimit-remaining": "42", "x-ratelimit-reset": String(NOW / 1000 + 60) };

  it("remembers the owner's limit from every answer, also a 304", async () => {
    for (const status of [200, 304]) {
      const api = activity(status, headers);
      expect(api.rateLimit("acme")).toBeUndefined();
      await api.pullsUpdated(repo);
      expect(api.rateLimit("acme")).toEqual({ limit: 5000, remaining: 42, resetAt: NOW + 60_000 });
    }
  });

  it("remembers an exceeded limit, and waits as long as a secondary limit asks", async () => {
    const primary = activity(403, { ...headers, "x-ratelimit-remaining": "0" });
    await expect(primary.pullsUpdated(repo)).rejects.toThrow("403");
    expect(primary.rateLimit("acme")).toEqual({ limit: 5000, remaining: 0, resetAt: NOW + 60_000 });
    const secondary = activity(429, { ...headers, "retry-after": "30" });
    await expect(secondary.pullsUpdated(repo)).rejects.toThrow("429");
    expect(secondary.rateLimit("acme")).toEqual({ limit: 5000, remaining: 0, resetAt: NOW + 30_000 });
  });
});
