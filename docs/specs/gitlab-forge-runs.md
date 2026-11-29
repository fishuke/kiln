# GitLab repositories get real runs and merge requests

## Problem

A factory can list `{ forge: gitlab, owner, name }` repositories, and Kiln routes labels, comments and
webhooks for them through the GitLab forge (`IntegrationHub.forgeFor`). The work itself does not: runs
clone and push with `kiln.forge.cloneUrl` and `kiln.forge.sandboxToken`, and the workflow opens and
updates pull requests, reads checks, comments and labels with `kiln.forge`, which is the GitHub forge
(or the local fake when GitHub is not configured). A GitLab factory clones the wrong repository and
never opens a merge request.

`GitLabForge` also has no `sandboxToken`, so even a correct clone URL would carry Kiln's run token,
which GitLab does not accept.

## Change

- `packages/engine`: runs and the workflow use the repository's own forge
  (`kiln.integrations.forgeFor(repo)`) for clone URLs, sandbox tokens, opening and updating pull
  requests, checks, comments, labels and pull request files. Repositories without a `forge` (or on the
  default forge) keep using `kiln.forge`, so GitHub behaves as before.
- `packages/integrations`: `GitLabForge.sandboxToken()` returns its token, like `GitHubForge` with a
  plain token. The sandbox clones and pushes `https://oauth2:<token>@<host>/<group>/<project>.git`.

Out of scope: the merge gate and person reviews (GitHub only), GitLab config repos, per-factory bot
tokens, and merge requests targeting a default branch other than `main`.

## Acceptance criteria

- A work item on a factory whose repository is `forge: gitlab` is cloned from the GitLab forge, and
  its merge request is opened and labeled on the GitLab forge; the default forge gets no pull request.
- `GitLabForge.sandboxToken()` returns the configured token.
- Existing GitHub factories behave the same (the engine test suite passes unchanged).

## Security

With a plain token (GitHub or GitLab), the sandbox clones with that token, so the agent in a run can
read it. The GitLab docs page says so and recommends a token limited to the factory's projects.
