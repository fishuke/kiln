# linear-session template

One agent per Linear session ([ADR-021](../../../docs/adr/0021-linear-session-runner.md)). Delegate an issue to the Kiln app in Linear and the agent:

- starts at once, with the issue, every comment thread and the issue's uploads,
- works in a sandbox that stays between replies and resumes its Claude session,
- asks with Linear's select when it needs a decision,
- pushes and keeps a draft pull request up to date after every turn.

The runner has open internet access (`egress: ["*"]`). Private, loopback and link-local addresses and cloud metadata stay blocked. The command guard blocks only clearly destructive or production commands and never stops to ask.

Set the `LINEAR_API_KEY` secret for the Linear MCP server. Add MCP servers your work needs (for example observability) to `agents/engineer/agent.md`.

Create a factory from it with `kiln init --template linear-session`, edit `factory.yaml`, then `kiln validate .` and `kiln apply .`.
