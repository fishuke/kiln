import { describe, expect, it } from "vitest";
import { FakeForge, GitHubForge } from "./forge";

const repo = { owner: "acme", name: "web" };
const GHE = "https://ghe.example.com";

/** A GitHub that answers the Git data API; `tip` is the evidence branch's commit, if it exists. */
function github(tip?: string) {
  const calls: { method: string; path: string; body?: Record<string, unknown> }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace(`${GHE}/api/v3`, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ method, path, body });
    const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    if (method === "GET" && path.endsWith("/git/ref/heads/kiln/evidence")) return tip ? json({ object: { sha: tip } }) : json({ message: "Not Found" }, 404);
    if (method === "GET" && path.endsWith(`/git/commits/${tip}`)) return json({ tree: { sha: "tree-old" } });
    if (path.endsWith("/git/blobs")) return json({ sha: `blob-${calls.filter((c) => c.path.endsWith("/git/blobs")).length}` }, 201);
    if (path.endsWith("/git/trees")) return json({ sha: "tree-new" }, 201);
    if (path.endsWith("/git/commits")) return json({ sha: "c0ffee" }, 201);
    return json({});
  }) as typeof globalThis.fetch;
  return { calls, forge: new GitHubForge({ token: "t", baseUrl: `${GHE}/api/v3`, webUrl: GHE, fetch }) };
}

const files = [
  { path: "wi_1/run_1-before count.png", content: new Uint8Array([1, 2, 3]) },
  { path: "wi_1/run_1-after.png", content: new Uint8Array([4]) },
];

describe("publishFiles", () => {
  it("GitHub: starts the branch with a commit of its own and returns addresses pinned to it", async () => {
    const { calls, forge } = github();
    const urls = await forge.publishFiles(repo, { branch: "kiln/evidence", message: "Evidence", files });
    expect(urls).toEqual([
      { path: files[0]!.path, url: `${GHE}/acme/web/blob/c0ffee/wi_1/run_1-before%20count.png?raw=true` },
      { path: files[1]!.path, url: `${GHE}/acme/web/blob/c0ffee/wi_1/run_1-after.png?raw=true` },
    ]);
    const body = (suffix: string, method = "POST") => calls.find((c) => c.method === method && c.path.endsWith(suffix))!.body!;
    expect(calls.filter((c) => c.path.endsWith("/git/blobs")).map((c) => c.body)).toEqual([
      { content: "AQID", encoding: "base64" },
      { content: "BA==", encoding: "base64" },
    ]);
    expect(body("/git/trees")).toEqual({
      tree: [
        { path: files[0]!.path, mode: "100644", type: "blob", sha: "blob-1" },
        { path: files[1]!.path, mode: "100644", type: "blob", sha: "blob-2" },
      ],
    });
    expect(body("/git/commits")).toEqual({ message: "Evidence", tree: "tree-new", parents: [] });
    expect(body("/git/refs")).toEqual({ ref: "refs/heads/kiln/evidence", sha: "c0ffee" });
  });

  it("GitHub: adds to a branch that exists, keeping what is on it", async () => {
    const { calls, forge } = github("abc123");
    await forge.publishFiles(repo, { branch: "kiln/evidence", message: "Evidence", files: [files[1]!] });
    expect(calls.find((c) => c.path.endsWith("/git/trees"))!.body).toMatchObject({ base_tree: "tree-old" });
    expect(calls.find((c) => c.method === "POST" && c.path.endsWith("/git/commits"))!.body).toMatchObject({ parents: ["abc123"] });
    expect(calls.find((c) => c.method === "PATCH")).toMatchObject({ path: "/repos/acme/web/git/refs/heads/kiln/evidence", body: { sha: "c0ffee" } });
    expect(calls.some((c) => c.method === "POST" && c.path.endsWith("/git/refs"))).toBe(false);
  });

  it("the fake records the files and returns an address per file", async () => {
    const forge = new FakeForge();
    const urls = await forge.publishFiles(repo, { branch: "kiln/evidence", message: "Evidence", files: [files[1]!] });
    expect(urls).toEqual([{ path: "wi_1/run_1-after.png", url: "https://forge.test/acme/web/blob/kiln/evidence/wi_1/run_1-after.png?raw=true" }]);
    expect(forge.published).toEqual([{ repo: "acme/web", branch: "kiln/evidence", path: "wi_1/run_1-after.png", bytes: 1 }]);
  });
});
