import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { githubAppManifest, HttpGitHubAppAuth } from "./github";

const now = Date.parse("2026-12-07T12:00:00Z");
const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const READ = { contents: "read", issues: "read", pull_requests: "read", checks: "read", actions: "read", metadata: "read" };

/** A GitHub that grants or refuses the Dependabot alerts permission on token requests. */
function github(grantsAlerts: boolean) {
  const tokenBodies: Record<string, string>[] = [];
  const fetch = (async (url: string, init: RequestInit = {}) => {
    if (url.endsWith("/app/installations?per_page=100")) return Response.json([{ id: 88, account: { login: "acme" } }]);
    if (url.endsWith("/app/installations/88/access_tokens")) {
      const body = JSON.parse(String(init.body)) as { permissions: Record<string, string> };
      tokenBodies.push(body.permissions);
      if (body.permissions.vulnerability_alerts && !grantsAlerts) {
        return new Response(JSON.stringify({ message: "The permissions requested are not granted to this installation." }), { status: 422 });
      }
      return Response.json({ token: `ghs_${tokenBodies.length}`, expires_at: new Date(now + 3600_000).toISOString() });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { tokenBodies, auth: new HttpGitHubAppAuth({ appId: "1", privateKey: pem, now: () => now, fetch }) };
}

describe("Dependabot alerts for the CVE factory", () => {
  it("the app manifest asks to read Dependabot alerts and subscribes to dependabot_alert", () => {
    const m = githubAppManifest({ name: "Kiln", publicUrl: "https://kiln.example.com", webUrl: "https://kiln.example.com" });
    expect(m.default_permissions).toMatchObject({ vulnerability_alerts: "read" });
    expect(m.default_events).toContain("dependabot_alert");
  });

  it("an agent's read-only token can read Dependabot alerts when the installation granted it", async () => {
    const { auth, tokenBodies } = github(true);
    expect(await auth.readToken("acme", ["web"])).toBe("ghs_1");
    expect(tokenBodies).toEqual([{ ...READ, vulnerability_alerts: "read" }]);
  });

  it("falls back to the plain read token, once per installation, when the installation has not accepted it", async () => {
    const { auth, tokenBodies } = github(false);
    expect(await auth.readToken("acme", ["web"])).toBe("ghs_2");
    expect(await auth.readToken("acme", ["other"])).toBe("ghs_3");
    expect(tokenBodies).toEqual([{ ...READ, vulnerability_alerts: "read" }, READ, READ]);
  });
});
