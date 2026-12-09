# ADR-025: Tasks pick up again after a restart, up to a limit

Status: Accepted · Date: 2026-12-09 · Amends [ADR-011](0011-agent-foreman.md)

## Context
Runs live in the API process, so a restart (a deploy, a crash, the host rebooting) cuts off whatever was running. Pipeline tasks used to stop as blocked until a person pressed Retry, although every stage can run again. ADR-011 says that for an agent foreman "a restart doesn't stop the task": it hears which runs were cut off and decides. Neither holds up when the task's own work is what brings Kiln down (a run that exhausts the host, for example): picking up after every restart then loops forever.

## Decision
- On startup a task that was working picks up again by itself at the stage that was cut off, keeping its loop counts. A session's turn, which owes a person an answer, still stops as blocked.
- The work item records where the last restart cut it off and how many restarts in a row cut it off there (`restarts`). When that count passes `KILN_RESTART_RESUMES` (default 2), the task stops as blocked with the reason, and a person retries it or sends a message. `0` turns picking up off.
- For a pipeline task the point is the stage, and a stage that ends (finished, or waiting) starts the count afresh.
- For an agent foreman the point is its work as a whole, because every turn ends in a wait and its turn number moves on with each restart. The count starts afresh when a foreman turn reads an event that shows the task moved on after the restart: a run that finished in this process, a person's message or gate decision, or a CI wait that finished. The turn clears it under the per-item lock.
- Retry, or a message that sends a stopped task back to work, also starts the count afresh. Each pick-up is audited as `work_item.resumed_after_restart`.

## Consequences
- A single restart, such as a deploy, no longer needs anyone: tasks carry on, and the conversation says so.
- ADR-011's "a restart doesn't stop the task" now holds up to the limit, for agent and pipeline tasks alike.
- A stage that crashes Kiln stops after a few restarts instead of taking the server down in a loop.
