---
agent: foreman
triggers:
  - provider: schedule
    event: cron_fired
    schedule: { cron: "@hourly", name: alert-poll }
---
Check this factory's repositories for open Dependabot alerts and fix the ones nobody has handled yet.

1. For each repository, list open alerts: `gh api "repos/<owner>/<repo>/dependabot/alerts?state=open&per_page=100"`.
2. Skip an alert when an open pull request or issue already names its GHSA id (`gh search prs "<GHSA id>" --repo <owner>/<repo> --state open`, same for issues).
3. Take the remaining alerts in order of severity, critical first. Handle at most three per run; the next run picks up the rest.
4. For each one, run triage, then implementation and review as the cve-fixing skill describes. One alert, one pull request.

If `gh api` answers 403 for the alerts endpoint, the GitHub App lacks the Dependabot alerts permission: stop and tell a person to accept it in the App's installation settings. If it answers 404 or an empty list, Dependabot alerts are off or there is nothing to do: end quietly.
