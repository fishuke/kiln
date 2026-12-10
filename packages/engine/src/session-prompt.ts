import type { LinearComment, LinearIssueContext } from "@kiln/integrations";

/**
 * The prompt of a session work item (ADR-021): the issue as the agent sees it when one agent works a Linear session.
 * The layout follows Cyrus's issue prompt (Apache-2.0), so agents and people moving from it see the same thing.
 */

export type SessionRepository = { name: string; baseBranch: string };

/** Added to the agent's instructions in a session: plan with a task list, and how the last message reads. */
export const SESSION_INSTRUCTIONS = `<task_management_instructions>
Use your task tools (TodoWrite, or TaskCreate and TaskUpdate) throughout:
- Create a task list at the start of your work and break the work into small, actionable items.
- Mark a task in progress when you start it and completed as soon as it is done. Keep one task in progress at a time.
- Add tasks as you discover them.
</task_management_instructions>

<github_cli_media>
GitHub CLI 2.99.0 and later can attach images and videos to issues, pull requests and comments with \`--attach <path>\`, for example \`gh pr comment --attach ./screenshot.png\`. Check \`gh --version\` first.
</github_cli_media>

<visual_proof>
A change a person can see in a page or app (layout, text, a button, a form, a page's behavior) is not done until you have recorded a short video of it working. A unit test does not replace it. Before you end the turn:
1. Open the page (a file:// URL works for a static page) or start the app and wait until it answers.
2. With Playwright, record the path a user takes and end on the result: \`const context = await browser.newContext({ recordVideo: { dir: ".kiln/artifacts" } })\`, do the clicks, then \`await context.close()\` so the video is written.
3. Check that a .webm file is in \`.kiln/artifacts/\`. Never commit it: Kiln links it from the pull request.
If no browser can run in your sandbox, say so in your last message instead of skipping it silently.
</visual_proof>`;

const INTERACTION = `<interaction_protocol>
- For branching decisions (A vs B, "which approach?"), call \`AskUserQuestion\`. Do not write questions into a summary, where they get buried.
- Reply in the issue's language, including \`AskUserQuestion\` text and option labels.
- The last message you write is what the person reads. End with the answer, the pull request link or an \`AskUserQuestion\`, not a \`git status\` recap. Do not mention \`.kiln/\` or other paths Kiln manages.
- If the right fix needs a repository you do not have, stop and call \`AskUserQuestion\`. Do not substitute a worse design to stay in scope.
</interaction_protocol>`;

const esc = (s: string) => s.replace(/\{\{/g, "{ {");

/** Comment threads: each root comment with its replies, oldest first. */
export function commentThreads(comments: LinearComment[]): string {
  const roots = comments.filter((c) => !c.parentId || !comments.some((p) => p.id === c.parentId));
  if (!roots.length) return "No comments yet.";
  const one = (c: LinearComment, tag: string, pad: string) =>
    `${pad}<${tag}>\n${pad}  <author>@${c.author}</author>\n${pad}  <timestamp>${c.createdAt}</timestamp>\n${pad}  <content>\n${esc(c.body)}\n${pad}  </content>\n${pad}</${tag}>`;
  return roots
    .map((root) => {
      const replies = comments.filter((c) => c.parentId === root.id);
      const body = [one(root, "root_comment", "  ")];
      if (replies.length) body.push("  <replies>", ...replies.map((r) => one(r, "reply", "    ")), "  </replies>");
      return ["<comment_thread>", ...body, "</comment_thread>"].join("\n");
    })
    .join("\n\n");
}

/** Linear upload links in markdown text; only Linear's upload host, so the token never goes anywhere else. */
export function uploadUrls(text: string): string[] {
  const found = [...text.matchAll(/https:\/\/uploads\.linear\.app\/[^\s)"'<>\]]+/g)].map((m) => m[0]);
  return [...new Set(found)];
}

export function sessionPrompt(input: {
  issue: LinearIssueContext;
  repositories: SessionRepository[];
  newComment?: { author: string; text: string };
  /** No routing rule picked a repository: the agent asks which before it changes code. */
  askRepository?: boolean;
}): string {
  const { issue, repositories } = input;
  const context =
    repositories.length > 1
      ? ["<repositories>", ...repositories.map((r) => `  <repository name="${r.name}">\n    <working_directory>${r.name.split("/").at(-1)}/</working_directory>\n    <base_branch>${r.baseBranch}</base_branch>\n  </repository>`), "</repositories>"].join("\n")
      : `<context>\n  <repository>${repositories[0]?.name ?? ""}</repository>\n  <working_directory>.</working_directory>\n  <base_branch>${repositories[0]?.baseBranch ?? ""}</base_branch>\n</context>`;
  const a = issue.assignee;
  const parts = [
    context,
    "",
    "<linear_issue>",
    `  <id>${issue.id}</id>`,
    `  <identifier>${issue.identifier}</identifier>`,
    `  <title>${esc(issue.title)}</title>`,
    "  <description>",
    esc(issue.description || "No description provided"),
    "  </description>",
    `  <state>${issue.state}</state>`,
    `  <priority>${issue.priority ?? "None"}</priority>`,
    `  <labels>${issue.labels.join(", ")}</labels>`,
    `  <url>${issue.url}</url>`,
    "  <assignee>",
    `    <linear_display_name>${a?.name ?? ""}</linear_display_name>`,
    `    <linear_profile_url>${a?.url ?? ""}</linear_profile_url>`,
    `    <github_user_id>${a?.gitHubUserId ?? ""}</github_user_id>`,
    "  </assignee>",
    "</linear_issue>",
    "",
    "<linear_comments>",
    commentThreads(issue.comments),
    "</linear_comments>",
  ];
  if (input.newComment)
    parts.push(
      "",
      "<new_comment_to_address>",
      `  <author>${input.newComment.author}</author>`,
      "  <content>",
      esc(input.newComment.text),
      "  </content>",
      "</new_comment_to_address>",
      "",
      "IMPORTANT: Focus specifically on addressing the new comment above. This is a new request that requires your attention.",
    );
  if (input.askRepository)
    parts.push(
      "",
      `<repository_selection>\nNo routing rule picked a repository for this issue, so every repository is checked out. Before you change any code, call \`AskUserQuestion\` to ask which of these to work in: ${repositories.map((r) => r.name).join(", ")}.\n</repository_selection>`,
    );
  parts.push("", INTERACTION);
  return parts.join("\n");
}

