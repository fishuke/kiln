# cve template

Turns Dependabot alerts into tested upgrade pull requests that a person merges.

An hourly schedule polls each repository's open Dependabot alerts, so it works where GitHub cannot send webhooks to Kiln. Triage decides whether a safe fix exists; implementation opens one pull request per alert; review checks it against the advisory. Alerts without a safe fix become an issue.

1. `kiln init --template cve`, then list your repositories in `factory.yaml` and add your package registries to `runners/linux-node.yaml`.
2. Give Kiln's GitHub App the Dependabot alerts (read) permission and accept it on the installation. Apps created from Kiln after this change ask for it already.
3. Turn on Dependabot alerts for the repositories.
4. `kiln validate .` and `kiln apply .`.
