import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(__dirname, "../../../deploy/egress-proxy/run-acl.sh");

/** Ask the proxy's ACL helper about each host for one sandbox, as squid does. */
function ask(allow: string[], deny: string[], hosts: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "kiln-acl-"));
  writeFileSync(join(dir, "10.1.0.2.allow"), `${allow.join("\n")}\n`);
  writeFileSync(join(dir, "10.1.0.2.deny"), `${deny.join("\n")}\n`);
  const run = (kind: string) =>
    execFileSync("sh", [script, kind], { input: hosts.map((h) => `10.1.0.2 ${h}\n`).join(""), env: { ...process.env, KILN_EGRESS_RULES: dir } })
      .toString()
      .trim()
      .split("\n");
  const allowed = run("allow");
  const denied = run("deny");
  const open = run("open");
  return Object.fromEntries(hosts.map((h, i) => [h, denied[i] === "OK" ? "denied" : allowed[i] === "OK" ? "allowed" : open[i] === "OK" ? "open" : "blocked"]));
}

describe("egress proxy ACL (ADR-018, ADR-021)", () => {
  it("matches literal hosts and subdomains, and never treats * as a host", () => {
    expect(ask(["registry.npmjs.org", ".github.com"], [], ["registry.npmjs.org", "api.github.com", "github.com", "evil.test"])).toEqual({
      "registry.npmjs.org": "allowed",
      "api.github.com": "allowed",
      "github.com": "allowed",
      "evil.test": "blocked",
    });
  });

  it("opens every public host for *, but never private addresses, metadata or denied hosts", () => {
    expect(ask(["*"], ["evil.test"], ["docs.example.com", "8.8.8.8", "evil.test", "10.0.0.5", "172.20.1.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "localhost", "host.docker.internal", "metadata.google.internal", "[::1]", "postgres"])).toEqual({
      "docs.example.com": "open",
      "8.8.8.8": "open",
      "evil.test": "denied",
      "10.0.0.5": "blocked",
      "172.20.1.1": "blocked",
      "192.168.1.1": "blocked",
      "127.0.0.1": "blocked",
      "169.254.169.254": "blocked",
      localhost: "blocked",
      "host.docker.internal": "blocked",
      "metadata.google.internal": "blocked",
      "[::1]": "blocked",
      postgres: "blocked",
    });
  });
});
