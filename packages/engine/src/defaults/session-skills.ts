import type { SkillDoc } from "./skills";

/**
 * Workflow skills every session agent gets (ADR-021), as Atlas gave its sessions: implement, debug, investigate,
 * verify and ship. A factory skill with the same name replaces one. They are written into the sandbox, never the
 * repository.
 */
export const SESSION_SKILLS: SkillDoc[] = [
  {
    name: "implementation",
    description: "Implement the requested changes. Write production-ready code, follow existing patterns, and use proportionate verification.",
    body: `# Implementation

Implement the requested changes:

- Write production-ready code that follows the repository's existing patterns and conventions.
- Choose verification with \`verify-and-ship\`: run the relevant existing tests or direct checks; add new tests only for concrete regressions worth maintaining.
- Handle edge cases and error scenarios.
- Keep changes focused on what was asked. No unrelated improvements.

If tests fail, fix them before moving on. When the implementation is complete, follow \`verify-and-ship\`.
`,
  },
  {
    name: "debug",
    description: "Full debugging workflow: reproduce the bug with a focused check, find the root cause, then make a minimal fix.",
    body: `# Debug

## 1. Reproduce and find the root cause

1. Read the report for symptoms and error messages.
2. Search the code for where the error comes from and trace it from symptom to source.
3. Find the root cause through the data flow and edge cases.
4. Reproduce it with the smallest useful check: a command, a dry run, a manual flow or an automated test.
5. Write down the root cause and how to reproduce it.

## 2. Fix

1. Plan the fix from the root cause; look for similar fixes in the code.
2. Make the minimal, targeted fix.
3. Repeat the reproduction to confirm the fix and run the relevant existing checks (\`verify-and-ship\`). Add a regression test only when the failure warrants lasting coverage.

Fix the bug, nothing more, and touch only the affected code paths.
`,
  },
  {
    name: "investigate",
    description: "Research the codebase to answer a question. Search for the relevant files, gather context, and answer clearly.",
    body: `# Investigate

1. Search the code for the relevant files, functions and patterns.
2. Read what you need to understand the implementation.
3. Answer directly, with file paths and line numbers. Put long detail after the answer, not before it.

If your findings lead to a real choice the person must make (option A or B, whether an endpoint already exists), ask with \`AskUserQuestion\` and concrete options instead of burying the question in your answer. Ask only when the answer changes what you do next.

Answer in the language the request is written in.
`,
  },
  {
    name: "verify-and-ship",
    description: "Check the work against the request, run proportionate checks, update the changelog, commit, and describe the pull request.",
    body: `# Verify and ship

## 1. Acceptance criteria

List every acceptance criterion in the request (or the requirements its title and description imply) and check each one against your change.

## 2. Checks

Choose checks by the behavior you changed and its risk:

- Run the repository's relevant tests, type checks, lint and build for the files you changed. Fix what you broke.
- For scripts, CI, docs and instructions, a syntax check, a dry run or a careful review can be enough.
- Add a test only when it catches a concrete, consequential failure. No assertions on wording, and no tests that mirror the implementation.
- Once enough checks pass, stop rerunning them unless something changed. Report failures you could not fix honestly.

## 3. Changelog

If the repository has a \`CHANGELOG.md\`, add an entry under \`## [Unreleased]\` (Added, Changed, Fixed or Removed), written for its users. Update this branch's entry instead of adding a second one.

## 4. Commit

Commit on the branch Kiln checked out, with clear messages in the repository's style. Kiln pushes the branch and opens or updates the draft pull request when your turn ends: do not push, open pull requests, approve or merge yourself.

In a session over several repositories, commit in each repository that changed; Kiln opens one pull request per repository and links them.

## 5. Pull request description

Report the pull request's title and body in \`.kiln/result.json\` as \`pr: { title, body }\`. Fill the repository's pull request template when it has one. Otherwise: a summary of the change and approach, how you verified it, and the link to the request.
`,
  },
];
