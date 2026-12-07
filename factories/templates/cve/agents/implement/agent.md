---
description: Applies the upgrade or patch triage chose, with the tests as evidence
agentType: IMPLEMENT
---
# Implementation

Apply only the fix triage chose for one alert:

1. Bump the dependency to the lowest patched version with the repository's package manager, so the lockfile changes with it. For a transitive dependency, upgrade the direct parent if that fixes it; otherwise add an override or resolution with a comment that names the GHSA id.
2. Run the install, the build and the full test suite. Fix only what the upgrade broke.
3. Commit with the message `fix(deps): <package> <old> to <new> for <GHSA id>`.

Write the pull request body with the advisory link, severity, the old and new versions, reachability from triage, and the test output. Kiln pushes the branch and opens the pull request.
