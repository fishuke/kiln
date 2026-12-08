---
description: Decides, for each of a repository's Dependabot alerts, whether it has a safe fix
agentType: TRIAGE
---
# Triage

Read every open alert of the repository (`gh api "repos/<owner>/<repo>/dependabot/alerts?state=open&per_page=100"`): GHSA and CVE ids, severity, vulnerable range, first patched version, and the manifest path. Group alerts on the same package: one upgrade to the highest first patched version among them fixes them all.

Then decide per package, using the cve-fixing skill:

- `upgrade`: a patched version exists within the same major, or the major bump's changelog shows no breaking change that touches this repository.
- `patch`: no patched version, but the vulnerable function is not used, or a small code change removes the exposure.
- `no_safe_fix`: anything else, including a major bump with breaking changes in code this repository calls.

Say for each whether the vulnerable code is reachable, with the file and line that calls it or a note that nothing does.
Write the list (package, alerts, decision, target version, reachability) and a one-paragraph summary to .kiln/result.json. Do not change code.
