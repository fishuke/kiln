---
description: Checks a repository's security-update pull request against its advisories
agentType: REVIEW
---
# Review

Check that the pull request fixes every alert it lists: each new version is at or above the first patched version in its advisories, and the lockfile resolves to it everywhere.
Read each upgraded dependency's changelog between the two versions for breaking changes in APIs this repository calls.
Confirm the tests ran and passed, that the alerts left out are listed with a reason, and that nothing unrelated changed.
Report a verdict (accepted, changes_requested, needs_human) with findings per package. Never approve or merge.
