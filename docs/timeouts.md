# Timeouts and terminal access

Open **Settings → Timeouts** in the native workbench. Only the installation owner can view and save the workbench policy. The server persists it in the local database and rejects edits from a stale settings window. Restoring defaults changes the form until you save.

New turns, launch confirmations and terminals use the saved settings. A running turn keeps its original approval window. Saving does not renew an existing grant, restart a process or change a running task. A change to a schedule's grace period applies when the scheduler next checks a due item. Idle process retention applies when a CLI returns to the pool.

In a native session, a question waiting for your answer suspends the inactivity timer. The timer restarts with the full interval after the last question, active tool, background job and pending approval have cleared. An approval still expires on its own schedule. Questions grant no permissions.

## Workbench settings

| Control | Default | Allowed values | Effect |
| --- | ---: | ---: | --- |
| Tool approval | 2 min | 1–1,440 min | Reject an unanswered action. The agent may stop on denial. |
| Private launch confirmation | 2 min | 1–1,440 min | Expire a proposal before starting a paid or privileged task. Changing agent or finding the project busy keeps the original expiry. |
| Coding and review inactivity | 30 min | 1–1,440 min | Stop a native turn with no new output or tool progress. There is no total duration cap. |
| Interactive terminal input inactivity | 15 min | 1–1,440 min | Release the exclusive project when the operator stops typing. Output, resizing and heartbeats do not count as input. |
| Interactive terminal lifetime | 120 min | 0–1,440 min | Bound the duration of write access even during use. Set 0 to disable this limit alone. |
| Interactive terminal connection loss | 95 s | 65–600 s | Clean up abandoned shells after losing contact with the browser. Heartbeats normally arrive every 30 seconds. |
| Read-only terminal grant | 5 min | 1–1,440 min | Expire access to the restricted command list. Switching panels or closing it also revokes the grant. |
| Idle CLI retention | 10 min | 0–60 min | Reuse eligible processes to speed up the next turn. Set 0 to disable reuse. |
| Schedule grace period | 30 min | 1–1,440 min | Skip a late occurrence once its start window passes. This has no effect on a running job. |
| Short request deadline | 120 s | 10–1,800 s | Bound non-streaming requests and short calls such as drafting replies, shared repository questions and review selection. |
| Team assistant inactivity | 30 min | 1–1,440 min | Limit stalled group and scheduled team replies, including compatible streaming models. |
| Standalone worker lifetime | 30 min | 1–1,440 min | Limit ordinary jobs claimed by a separately installed worker. Group and scheduled assistant jobs use the team inactivity clock. Upgrade the worker to receive these settings. |

The task center warns after two thirds of the coding inactivity window. With the default settings, the warning appears after 20 minutes and the turn stops after 30 minutes without progress. New output or tool progress clears the warning. A retry signal alone does not extend the deadline. No extra model request or periodic task scan is required.

Egri pauses the coding inactivity clock during a pending approval, a live Claude Code background task, or a foreground Claude Code shell command, agent or task wait. A quiet background job can run past the inactivity limit. The full interval starts again once the last of these waits ends. The conversation and task center show this state. A CLI that never reports completion may require a manual stop. Native command limits and approval deadlines still apply.

A question asking for user input is part of the turn and uses the coding inactivity window. Explicit cancellation, loss of permissions and shutdown still take precedence. A prolonged approval can leave a project busy and a prolonged model run can consume additional tokens.

The interactive terminal closes when any enabled terminal limit is reached. The server checks on input and about every two seconds. Closing the panel or losing the login or project authorization can also stop it. A running command may be interrupted and changes already written remain on disk.

Under **Other timeouts**, open a personal assistant's **Capabilities and permissions** to edit its own inactivity window (30 minutes by default, range 1–120 minutes) and read-only Bash timeout (120 seconds by default, range 1–1,800 seconds). These settings apply separately to each assistant. The inactivity clock continues while a command runs without reporting progress.

Personal assistant conversations use the same inactivity window for text, images and mixed messages. New text, reasoning, tool input or tool results reset the clock. A heartbeat or a retry does not. The short request deadline does not cut off an active image consultation. Image download and replay eligibility are handled separately.

## Fixed safeguards

These timers serve protocol, delivery, availability and access checks. A connection failure can end an operation even if a task still has time remaining. The workbench cannot extend limits enforced by a model provider, CLI, plugin, network proxy or operating system.

| Area | Behavior | Source |
| --- | --- | --- |
| CLI handoff | Claude waits 15 s for the next turn after certain intermediate results. This check excludes active compaction and ordinary model generation. Steering waits 30 s for confirmation, then reports an unknown outcome without resending. | [Claude](../server/runtime/claude.ts), [steering](../server/runtime/steering.ts) |
| Discovery and Git | Capability and model probes take 4–25 s depending on the adapter. Extension probes use 15 or 18 s. Local Git reads have a 10 s command timeout, branch operations 25 s and project or review Git operations up to 120 s per command. | [Runtime](../server/runtime/), [branches](../server/code/branches.ts) |
| Environment queries | Directory lookup has a 7 s deadline. SSH connection setup uses 15 s. Read-only remote paths use 35 or 42 s per query. Cluster requests use 10 s. | [Environment](../server/assistant-environment.ts), [query](../server/assistant-query.ts) |
| External workers | The coordinator drops stale presence after 16 s and treats a missing worker lease update after 25 s as a lost job. Ordinary unclaimed jobs expire after 5 min. A waiting private turn has a separate 10 min recovery guard. | [Coordinator](../server/hub.ts) |
| Remote devices | The server allows 10 s for handshake and 3 min for pairing. Heartbeats run every 10 s with a three-interval disconnect threshold. An unanswered command reports an unknown result after 12 s. Check the remote session before retrying. | [Devices](../server/devices/) |
| Messaging | History reads have a 10 s deadline. Image downloads use 3 s per image with a 20 s minimum and 120 s maximum. A progress card update can time out after 4 s. Outbound retries have a 10 min lifetime. Inbound recovery looks back up to 24 h, with confirmation required for messages over 10 min old and images recovered from history. | [History](../server/feishu-history.ts), [images](../server/feishu-images.ts), [progress](../server/reply-progress.ts), [delivery](../server/feishu-outbox.ts), [recovery](../server/recovery.ts) |
| Authentication and sharing | Browser sign-in tickets last 7 days. A preview link can last 1 hour, 1 day or 7 days as chosen at creation. Revocation can end access sooner. | [Tickets](../server/store.ts), [preview grants](../server/runtime/preview-shares.ts) |
| Upgrades | Release control waits 4 s for a response or 7 s to drain idle processes. A scheduled run due within 2 min blocks activation. The publisher checks active tasks separately. | [Release checks](../server/release.ts) |
