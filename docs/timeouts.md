# Timeouts and terminal access

Open **Settings → Timeouts** in the native workbench. Only the installation owner can view and save the workbench policy. The server persists it in the local database and rejects edits from a stale settings window. Restoring defaults changes the form until you save.

New turns, launch confirmations and terminals use the saved settings. A running turn keeps its original approval window. Saving does not renew an existing grant, restart a process or change a running task. A change to a schedule's grace period applies when the scheduler next checks a due item. Idle process retention applies when a CLI returns to the pool.

In a native session, a question waiting for your answer suspends the inactivity timer. The timer restarts with the full interval after the last question, active tool, background job and pending approval have cleared. An approval still expires on its own schedule. Questions grant no permissions.

## Workbench settings

| Control | Default | Allowed values | Effect |
| --- | ---: | ---: | --- |
| Tool approval | 2 min | 1–1,440 min | Reject an unanswered action. The agent may stop on denial. |
| Private launch confirmation | 2 min | 1–1,440 min | Expire a proposal before starting a paid or privileged task. Changing agent or finding the project busy keeps the original expiry. |
| Coding and review inactivity | 30 min | 30–1,440 min | Stop a native turn with no new output or tool progress. There is no total duration cap. |
| Interactive terminal input inactivity | 15 min | 1–1,440 min | Release the exclusive project when the operator stops typing. Output, resizing and heartbeats do not count as input. |
| Interactive terminal lifetime | 120 min | 0–1,440 min | Bound the duration of write access even during use. Set 0 to disable this limit alone. |
| Interactive terminal connection loss | 95 s | 65–600 s | Clean up abandoned shells after losing contact with the browser. Heartbeats normally arrive every 30 seconds. |
| Read-only terminal grant | 5 min | 1–1,440 min | Expire access to the restricted command list. Switching panels or closing it also revokes the grant. |
| Idle CLI retention | 10 min | 0–60 min | Reuse eligible processes to speed up the next turn. Set 0 to disable reuse. |
| Schedule grace period | 30 min | 1–1,440 min | Skip a late occurrence once its start window passes. This has no effect on a running job. |
| Team and compatible model inactivity | 30 min | 30–1,440 min | Applies to all team turns and compatible API calls, including drafts. |
| Standalone worker inactivity | 30 min | 30–1,440 min | Applies to development jobs on separate workers. Assistant jobs use the team setting. Upgrade the worker to apply this policy. |

The task center warns after two thirds of the coding inactivity window. With the default settings, the warning appears after 20 minutes and the turn stops after 30 minutes without progress. New output or tool progress clears the warning. A retry signal alone does not extend the deadline. No extra model request or periodic task scan is required.

Egri pauses the coding inactivity clock during a pending approval, a live Claude Code background task, or a foreground Claude Code shell command, agent or task wait. A quiet background job can run past the inactivity limit. The full interval starts again once the last of these waits ends. The conversation and task center show this state. A CLI that never reports completion may require a manual stop. Native command limits and approval deadlines still apply.

Explicit cancellation, loss of permissions and shutdown still take precedence. A prolonged approval can leave a project busy and a prolonged model run can consume additional tokens.

The interactive terminal closes when any enabled terminal limit is reached. The server checks on input and about every two seconds. Closing the panel or losing the login or project authorization can also stop it. A running command may be interrupted and changes already written remain on disk.

Under **Other timeouts**, open a personal assistant's **Capabilities and permissions** to set its inactivity window (30–120 minutes) and the inactivity interval for each read-only Bash command (1,800–7,200 seconds). Both default to 30 minutes. Upgrades raise shorter execution settings to the minimum, preserve longer inactivity intervals and retire the old fixed request deadline. Approval, access and connection policies remain separate.

The same clock covers direct and group chats, scheduled work, text, images, shared repository questions, reply drafting and review selection. New text, reasoning, tool arguments, results and command output reset the clock. Tool output also advances the parent task. When both timers are active the shorter interval applies. Heartbeats, retry notifications and usage reports alone do not count. Compatible APIs receive a streaming request. An endpoint that returns a single JSON response can only show progress once the response arrives. Egri does not retry the request to switch formats.

## Fixed safeguards

These timers serve protocol, delivery, availability and access checks. A connection failure can end an operation even if a task still has time remaining. The workbench cannot extend limits enforced by a model provider, CLI, plugin, network proxy or operating system.

| Area | Behavior | Source |
| --- | --- | --- |
| CLI handoff | Claude continuations share the coding inactivity window. Steering waits 30 s for confirmation, then reports an unknown outcome without resending. | [Claude](../server/runtime/claude.ts), [steering](../server/runtime/steering.ts) |
| Discovery and Git | Capability and model probes take 4–25 s depending on the adapter. Extension probes use 15 or 18 s. Git reads, branch operations and review fetches allow 30 minutes without output. Brief status and diff previews have separate display budgets. | [Runtime](../server/runtime/), [branches](../server/code/branches.ts) |
| Environment queries | Skills own connection setup. Read-only processes use the configured tool inactivity limit (at least 30 minutes). Cluster requests use 10 s. The legacy registry adapter retains its 7 s lookup and 15 s connection deadlines. | [Environment](../server/assistant-environment.ts), [query](../server/assistant-query.ts) |
| External workers | The coordinator drops stale presence after 16 s and treats a missing worker lease update after 25 s as a lost job. Unclaimed jobs and pending private recovery expire after 30 minutes without a start. | [Coordinator](../server/hub.ts) |
| Remote devices | The server allows 10 s for handshake and 3 min for pairing. Heartbeats run every 10 s with a three-interval disconnect threshold. An unanswered command reports an unknown result after 12 s. Check the remote session before retrying. | [Devices](../server/devices/) |
| Messaging | History reads have a 10 s deadline. Image downloads use 3 s per image with a 20 s minimum and 120 s maximum. A progress card update can time out after 4 s. Outbound retries have a 10 min lifetime. Inbound recovery looks back up to 24 h, with confirmation required for messages over 10 min old and images recovered from history. | [History](../server/feishu-history.ts), [images](../server/feishu-images.ts), [progress](../server/reply-progress.ts), [delivery](../server/feishu-outbox.ts), [recovery](../server/recovery.ts) |
| Authentication and sharing | Browser sign-in tickets last 7 days. A preview link can last 1 hour, 1 day or 7 days as chosen at creation. Revocation can end access sooner. | [Tickets](../server/store.ts), [preview grants](../server/runtime/preview-shares.ts) |
| Upgrades | Release control waits 4 s for a response or 7 s to drain idle processes. A scheduled run due within 2 min blocks activation. The publisher checks active tasks separately. | [Release checks](../server/release.ts) |
