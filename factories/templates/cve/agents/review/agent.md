---
description: Checks an upgrade pull request against its advisory
agentType: REVIEW
---
# Review

Check that the pull request fixes the alert it names: the new version is at or above the first patched version in the advisory, and the lockfile resolves to it everywhere.
Read the dependency's changelog between the two versions for breaking changes in APIs this repository calls.
Confirm the tests ran and passed, and that nothing unrelated changed.
Report a verdict (accepted, changes_requested, needs_human) with findings. Never approve or merge.
