import type { LinearIssueContext } from "@kiln/integrations";
import { describe, expect, it } from "vitest";
import { commentThreads, sessionPrompt, uploadUrls } from "./session-prompt";

const issue: LinearIssueContext = {
  id: "i1",
  identifier: "ENG-7",
  title: "Fix login",
  description: "The button does nothing.\n\n![shot](https://uploads.linear.app/a/b/shot.png)",
  url: "https://linear.app/acme/issue/ENG-7",
  state: "In Progress",
  priority: 2,
  branchName: "eng-7-fix-login",
  labels: ["Bug"],
  assignee: { name: "Ada", url: "https://linear.app/acme/profiles/ada", gitHubUserId: "42" },
  comments: [
    { id: "c1", author: "Ada", createdAt: "2026-12-01T10:00:00Z", body: "Also on mobile." },
    { id: "c2", parentId: "c1", author: "Bob", createdAt: "2026-12-01T11:00:00Z", body: "Confirmed." },
  ],
};

describe("session prompt (ADR-021)", () => {
  it("gives the agent the issue, its comment threads and the repository", () => {
    const prompt = sessionPrompt({ issue, repositories: [{ name: "acme/web", baseBranch: "main" }] });
    expect(prompt).toContain("<identifier>ENG-7</identifier>");
    expect(prompt).toContain("The button does nothing.");
    expect(prompt).toContain("<state>In Progress</state>");
    expect(prompt).toContain("<linear_display_name>Ada</linear_display_name>");
    expect(prompt).toContain("<repository>acme/web</repository>");
    expect(prompt).toContain("<base_branch>main</base_branch>");
    expect(prompt).toContain("<interaction_protocol>");
    expect(prompt).not.toContain("<new_comment_to_address>");
    expect(prompt).not.toContain("{{");
  });

  it("nests replies under their thread", () => {
    const threads = commentThreads(issue.comments);
    expect(threads.indexOf("Also on mobile.")).toBeLessThan(threads.indexOf("<replies>"));
    expect(threads).toMatch(/<reply>\s*<author>@Bob<\/author>/);
    expect(commentThreads([])).toBe("No comments yet.");
  });

  it("puts new messages last as the comment to address, and lists several repositories", () => {
    const prompt = sessionPrompt({
      issue,
      repositories: [
        { name: "acme/api", baseBranch: "main" },
        { name: "acme/web", baseBranch: "develop" },
      ],
      newComment: { author: "Bob", text: "and the footer" },
    });
    expect(prompt).toMatch(/<new_comment_to_address>[\s\S]*and the footer[\s\S]*<\/new_comment_to_address>/);
    expect(prompt).toContain('<repository name="acme/web">');
    expect(prompt).not.toContain("<context>");
  });

  it("finds Linear uploads in markdown, and nothing else", () => {
    expect(uploadUrls("![a](https://uploads.linear.app/x/y/a.png) [doc](https://uploads.linear.app/x/z/doc.pdf) ![b](https://evil.test/b.png)")).toEqual([
      "https://uploads.linear.app/x/y/a.png",
      "https://uploads.linear.app/x/z/doc.pdf",
    ]);
  });
});
