# cve template

Turns a repository's open Dependabot alerts into one tested pull request that a person merges.

A daily schedule polls each repository's open Dependabot alerts, so it works where GitHub cannot send webhooks to Kiln. Triage decides which alerts have a safe fix; one implementation run upgrades them all on one branch, one commit per package; review checks the result against the advisories. Alerts without a safe fix are listed in the pull request and in one issue. While the factory's pull request is open, later runs skip that repository.

1. `kiln init --template cve`, then list your repositories in `factory.yaml` and add your package registries to `runners/linux-node.yaml`.
2. Give Kiln's GitHub App the Dependabot alerts (read) permission and accept it on the installation. Apps created from Kiln after this change ask for it already.
3. Turn on Dependabot alerts for the repositories.
4. `kiln validate .` and `kiln apply .`.
