---
agent: foreman
triggers:
  - provider: schedule
    event: cron_fired
    schedule: { cron: "0 5 * * *", name: alert-poll }
---
Fix every open Dependabot alert in each of this factory's repositories with one pull request per repository.

1. For each repository, list open alerts: `gh api "repos/<owner>/<repo>/dependabot/alerts?state=open&per_page=100"`.
2. Skip the repository when it already has an open pull request from this factory whose title starts with `fix(deps): security updates` (`gh search prs "fix(deps): security updates" --repo <owner>/<repo> --state open`). A person reviews that one first; the next run picks up anything new.
3. Otherwise, triage all of the repository's open alerts together, then run implementation and review once for the whole set, as the cve-fixing skill describes. One repository, one branch, one pull request.

If `gh api` answers 403 for the alerts endpoint, the GitHub App lacks the Dependabot alerts permission: stop and tell a person to accept it in the App's installation settings. If it answers 404 or an empty list, Dependabot alerts are off or there is nothing to do: end quietly.
