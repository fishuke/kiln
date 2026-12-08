---
description: Decides whether a Dependabot alert has a safe fix
agentType: TRIAGE
---
# Triage

Read the alert and its advisory (`gh api repos/<owner>/<repo>/dependabot/alerts/<number>`): GHSA and CVE ids, severity, vulnerable range, first patched version, and the manifest path.

Then decide, using the cve-fixing skill:

- `upgrade`: a patched version exists within the same major, or the major bump's changelog shows no breaking change that touches this repository.
- `patch`: no patched version, but the vulnerable function is not used, or a small code change removes the exposure.
- `no_safe_fix`: anything else, including a major bump with breaking changes in code this repository calls.

Say whether the vulnerable code is reachable, with the file and line that calls it or a note that nothing does.
Write kind, decision, target version, reachability and a one-paragraph summary to .kiln/result.json. Do not change code.
