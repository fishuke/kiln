# Spec (GitHub issue #24): agents' gh CLI on any GitHub host

## Goal

The default `github` skill tells agents to read issues, pull requests and checks with `gh ... --repo <owner/repo>`. A run's sandbox gets what `gh` needs for that, on github.com, GHE.com (`<sub>.ghe.com`) and GitHub Enterprise Server, and nothing that can write.

## packages/integrations

- `Forge.agentAccess?(repos: RepoRef[]): Promise<{ env: Record<string, string>; hosts: string[] } | undefined>`: what a sandbox's CLI tools get for these repositories.
- `GitHubForge` implements it only when given `readToken` (GitHub App forges). It returns:
  - `GH_HOST`: the web host's hostname.
  - The token as `GH_TOKEN` for github.com and `*.ghe.com`, `GH_ENTERPRISE_TOKEN` for Enterprise Server (gh's own split).
  - `hosts`: the API hostname when it differs from the web hostname (api.github.com, api.<sub>.ghe.com); none on Enterprise Server.
- `HttpGitHubAppAuth.readToken(owner, repos)`: an installation token for those repositories with `contents, issues, pull_requests, checks, actions, metadata: read`. Never a write permission.
- A personal-token forge (`GITHUB_TOKEN`) returns no token: the token can write, and agents must not hold write credentials beyond the clone token.

## packages/engine

- `Runs`: at sandbox creation, the API hosts from `agentAccess` (repos of the first repository's owner) join the runner's egress list. At harness start, its `env` joins the harness env, so each turn gets a fresh token (they expire within the hour).
- Errors from `agentAccess` are audited and the run goes on without it.

## apps/api

- `appForge` passes `readToken` alongside `sandboxToken`.

## Not in scope

Worker-host dispatch, the GitHub MCP server, Studio sandboxes.
