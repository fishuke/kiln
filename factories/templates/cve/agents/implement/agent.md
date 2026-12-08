---
description: Applies every upgrade and patch triage chose for a repository, with the tests as evidence
agentType: IMPLEMENT
---
# Implementation

Apply all the fixes triage chose for this repository on one branch:

1. For each package, bump it to its target version with the repository's package manager, so the lockfile changes with it. For a transitive dependency, upgrade the direct parent if that fixes it; otherwise add an override or resolution with a comment that names the GHSA ids. Install once after all bumps.
2. Run the build and the full test suite. Fix only what the upgrades broke. When one upgrade breaks the tests and you cannot fix it in a few lines, revert that package alone, mark it `no_safe_fix` with the failing test, and keep the rest.
3. Commit each package separately with `fix(deps): <package> <old> to <new> (<GHSA ids>)`, so a reviewer can drop one.

Title the pull request `fix(deps): security updates for <n> alerts`. In its body, give a table of package, old and new version, GHSA ids, severity and reachability, then the alerts left without a safe fix, then the test output. Kiln pushes the branch and opens the pull request.
