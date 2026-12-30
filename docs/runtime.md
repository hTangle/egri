# Agent runtime

Choose Claude Code, Codex, OpenCode or a trusted [ACP adapter](acp-plugins.md) when creating a development session. Availability depends on installed executables, their authentication and advertised features. The runtime keeps the working directory and model selection with the session. Import an existing native session only from a project you trust.

Use the default permission mode to review sensitive actions. Full access lets the CLI change files or run commands under your OS identity. Stopping a turn does not undo work already performed. Inspect the changes before resuming.

## Projects and execution history

Use the project menu in the sidebar to remove a local project you added in the workbench. Confirm the path before removal. Egri unregisters the directory and hides its sessions. Files and saved history stay intact. Adding the original directory restores its sessions. Removing a registration does not revoke independent share links or access granted through another project.

Finish active work, resolve pending requests and queues, and close interactive terminals before removing a project. Cancel associated schedules, including paused ones, and disconnect session synchronization first. Manage startup directories and remote projects at their source.

Expand a turn’s execution steps to inspect individual tools. The heading stays visible as you scroll through long runs. Collapse it there to return to that part of the conversation.

## Long-running tasks

Native coding sessions, scheduled coding tasks and reviews have no fixed maximum duration. By default, Egri stops a turn after 30 consecutive minutes without new model output or tool progress. New reasoning and tool argument fragments count as activity without exposing their contents. Heartbeats, retries and usage counters do not reset the timer. Active tasks can continue to consume tokens until they finish or you stop them. Waiting for tool approval pauses this clock. The workbench owner can set [timeouts and terminal access periods](timeouts.md) in Settings.

## Assistant permissions

Open the personal assistant’s capabilities and permissions panel to check effective tool availability. The owner can configure read-only shell access, local skills, scheduling, dispatch and context limits. Shell access requires a working isolation backend. A local skill can describe an action even when execution is unavailable. The environment tool also requires an [operator plugin](integrations.md) and an explicit environment identifier in the current request.

Review local code using the repository permissions set in Egri. To review a merge request by link, configure a review provider. The server validates the repository and revision before reading code. A proposal can use a single agent or parallel read-only work with follow-up verification. Confirm the scope before approving. Review results return to the originating conversation.

Local and group access to [knowledge and skills](team.md) are separate. Confirm group visibility before sharing material. Personal conversations, internal activity and private tools must not be exposed through shared context.
