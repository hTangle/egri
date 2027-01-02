# Agent runtime

Choose Claude Code, Codex, OpenCode or a trusted [ACP adapter](acp-plugins.md) when creating a development session. Availability depends on installed executables, their authentication and advertised features. The runtime keeps the working directory and model selection with the session. Import an existing native session only from a project you trust.

Use the default permission mode to review sensitive actions. Full access lets the CLI change files or run commands under your OS identity. Stopping a turn does not undo work already performed. Inspect the changes before resuming.

## Projects and execution history

Use the project menu in the sidebar to remove a local project you added in the workbench. Confirm the path before removal. Egri unregisters the directory and hides its sessions. Files and saved history stay intact. Adding the original directory restores its sessions. Removing a registration does not revoke independent share links or access granted through another project.

Finish active work, resolve pending requests and queues, and close interactive terminals before removing a project. Cancel associated schedules, including paused ones, and disconnect session synchronization first. Manage startup directories and remote projects at their source.

Choose **View Git** in session details to see the current branch and tracked changes. Egri checks the project root and visible immediate subdirectories containing an ordinary Git directory. Hidden directories, dependency folders and child links are excluded. An empty Git marker in the parent is ignored. A repository that cannot be read is labelled separately. Search by repository name or choose **Changes only** to find a file. Unavailable repositories remain visible so they cannot be mistaken for clean ones. The selector only affects inspection. Commands, write permissions and branch operations still refer to the registered project.

Expand a turn’s execution steps to inspect individual tools. The heading stays visible as you scroll through long runs. Collapse it there to return to that part of the conversation.

When the agent shares a checklist, the **Session details** button shows the number of completed items. Expand **Task progress** to see each item’s status. Egri reads Codex turn plans, Claude Code TodoWrite and Tasks results, and ACP plans from OpenCode and compatible adapters. A turn can end with unfinished items. The last reported list stays visible after a refresh until a new request starts. Later Claude updates can resume tasks by ID.

For local web coding sessions, Egri opts into [Claude Code task tools](https://code.claude.com/docs/en/interactive-mode#task-list) and [OpenCode’s experimental todo tool](https://opencode.ai/docs/config/#todos) on OpenCode 2.4 and later 2.x builds. These switches apply only to the launched process. Egri leaves the CLI settings files untouched. Agents decide whether to use these tools. Some CLI and model combinations do not offer a planning tool.

If no native plan is visible and the final answer contains a top-level Markdown checklist, **Reply checklist** shows the checked and unchecked items separately. This read-only view does not generate model requests, mark tasks as verified, or create new work in the task center.

If the service restarts or an executor exits before reporting the end of its background jobs, Egri records how many were still outstanding. It pauses the queue and shows a warning in the conversation. Check task details and the files before resuming. The service cannot confirm the final state of a disconnected external process.

## Recovering an interrupted coding turn

For a local web coding request, Egri can resume the same native conversation once after a service restart or an unexpected CLI exit. Recovery uses the original agent and configured model, consumes the normal development budget, and appears under the original request in the conversation and task center.

- The owner’s original login must remain valid. The project, agent, native conversation, settings and permissions must still match. Egri checks that the previous process group is gone, reads the native transcript, inspects the workspace and checks available file snapshots and editor receipts.
- A safe checkpoint ends with confirmed tool results. Egri sends a continuation instruction referring to the saved conversation. It does not resubmit the original request. The recovered run uses restricted permissions even if the initial request used Full Access. Previous approval decisions cannot authorize new operations. Repeated command and edit requests matching saved receipts are blocked.
- Manual stops, denied or pending requests, active background jobs, incomplete tool results, conflicting changes and a second interruption require inspection. Check the execution steps and file changes before giving a new instruction. Verify any external effects separately, especially if a command may have reached another service. Egri cannot guarantee exactly-once effects in external systems.
- Recovery applies to eligible text turns in local Claude Code, Codex and OpenCode sessions started from the owner's web workspace. It excludes plan and review modes, slash commands, attachments, imported sessions, synchronized channels, agent handoffs, schedules, remote devices and plugins. Turns started before this feature was installed have no recovery grant.

## Coding chat privacy

Private coding topics mask recognized credentials and repeated values before generating the topic preview, splitting Markdown or saving a retry. History and queue previews apply the same filtering before truncation. If Egri cannot isolate a value, it withholds the unsafe content. The original development transcript stays intact. Masked commands cannot be approved. Turning on sync does not resend past messages.

For a single task dispatched from private chat, Egri returns the safe final answer in the same chat. Long answers and verification results continue across Markdown messages. Parallel analysis still returns a summary of each assignment.

## Following a task

With coding dispatch enabled for the personal assistant, the workspace owner can ask for a fix or feature in a private web consultation. For example, “Fix the rounding error in the shop project. Check that a ten percent discount on 20 gives 18.” Name one registered, accessible project with a unique directory name in the current message. The assistant decides whether the request clearly asks for implementation. Only the owner's original request is passed as the goal. The agent starts with default tool permissions. A busy project, missing access, or ambiguous target prevents automatic launch.

In the owner's private Feishu chat, approve the launch once. The approval covers subsequent verification and repair turns for the same request. Individual tool permissions and requests for a decision still apply. Group messages, other accounts, and scheduled tasks cannot start this workflow.

When the request includes an acceptance command and it fully covers the change, the agent can run it after the last edit and return a verified result in the same turn. Egri checks the recorded edit, command, order and status. Tests that ran before the final edit, unconfirmed commands, failed steps and tasks needing additional checks still get a separate verification turn. Each turn uses model quota. The verifier names its actual test commands. Egri checks those commands and their recorded outcomes before closing the task. An unrelated failed diagnostic must be identified separately. An actionable failure can start another repair and verification cycle. Repeated failure evidence, missing verification, rejected tools, changed access, or interruption stop the cycle. Interrupted tasks do not restart on their own. Check the working directory for partial changes.

A verified result returns to the originating conversation without a second confirmation. Web replies stay on the task record outside model history. No reply goes to the group that raised the issue. For manual control, ask only to track a problem. A tracked task can be handed off using a draft, with separate controls for verification and return.

Task details show the original web dispatch and each coding turn separately when usage is available. A turn may involve several model requests. The total includes cached input once per request. Cache hit rate is cached input divided by all input, excluding output. Missing cache data stays unknown. No extra model request is needed to display these counts.

An unresolved handoff can trigger one additional workspace reminder after you mark it read. Changing the reminder interval clears pending follow-ups. Pausing tracking, moving to another phase or losing access suppresses obsolete reminders. On reconnect, the browser checks the current state again. Follow-ups never send an external message or run a model.

## Long-running tasks

Native coding sessions, scheduled coding tasks and reviews have no fixed maximum duration. By default, Egri stops a turn after 30 consecutive minutes without new model output or tool progress. New reasoning and tool argument fragments count as activity without exposing their contents. Heartbeats, retries and usage counters do not reset the timer. Active tasks can continue to consume tokens until they finish or you stop them. Waiting for tool approval pauses this clock. The workbench owner can set [timeouts and terminal access periods](timeouts.md) in Settings.

## Assistant isolation and access logs

Default sharing still applies to eligible registered repositories. Per-repository exclusions and chat permissions take precedence. To exclude a repository from assistant reads locally, put an empty `.egri-private` file in its root. A marker in a parent directory also covers child repositories. Keep it in place across checkouts. The check uses the filesystem on the host serving the request. Removing the marker allows the configured policy to apply again. This does not retract messages, erase history or change a coding agent’s workspace permissions.

Shared code answers use committed snapshots. The owner’s read-only Bash switch also controls the following on-demand tools. Groups, other members and scheduled tasks cannot use these tools.

- List directories, read numbered line ranges and search for literal text. Use a project number and, for multi-repository workspaces, an optional direct child repository name. Paths are relative. Git searches use the local checkout. Only matching files are opened by Egri for screening. Plain directories are scanned in place.
- Inspect status, local and remote-tracking branches, commit summaries, versioned files, staged and unstaged patches, commit comparisons and line attribution. These tools run fixed local Git operations in a read-only sandbox with no network. They require a standard local Git directory. For a diff, first list changes, then request a relative path. Patches use the exact screened bytes.
- For shell pipelines, specify an optional array of relative paths in the Bash tool’s paths argument. Only screened copies enter that sandbox. Within a turn, repeated commands over the same scope recheck membership and file identity and reuse unchanged copies. Unscoped shell commands still prepare a filtered view of the selected projects. Views stop at 100,000 candidates or 512 MiB and are removed at turn end, including when the CLI process stays warm.

File reads screen the whole UTF-8 file (up to 1 MiB) before extracting lines. Dotfiles, ignored untracked files, linked files, binary content and suspected secrets are excluded. A missing result can mean that access was filtered. There is no fallback to an unrestricted shell.

Egri runs Secretlint’s built-in recommended rules locally alongside path and credential checks. Scans use a fixed configuration. Only digests of clean content are cached. Tools are checked against the live turn and its grants before returning data. A blocked input may require removing a credential before trying again. Unknown formats, images and information already shared require separate care. Keep private material outside shared repositories and exclude any sensitive project.

The workspace owner can read the last 10,000 access decisions through `GET /api/assistant/audit` using an authenticated workspace session. The API returns up to 100 records in descending order. Pass the last sequence number as `?before=<seq>` to get the preceding page. Each event has a time in Unix milliseconds, scope, operation, decision and installation-specific pseudonyms for the actor and resource. An allowed call indicates a permitted request, not proof of a completed action. The log omits prompts, raw paths, tool parameters, output and matched credentials.

## Assistant permissions

In **Capabilities and permissions → Web access and MCP**, select **Private chats**, **Group questions** or **Scheduled runs**. Save changes after selecting tools. All three start with no web or MCP grants. WebSearch and WebFetch require a compatible Claude Code installation and provider. Coding sessions keep their own permissions. Group grants apply to direct questions in all enabled groups, excluding proactive participation. Scheduled grants apply to personal assistant runs, independently of the private tool that creates schedules.

Egri reads the service user's Claude Code (`~/.claude.json`), Codex (`~/.codex/config.toml`) and OpenCode (`~/.config/opencode/opencode.json`) configurations. For a dedicated server, add a Claude-style mcpServers object to `~/.config/egri/mcp.json`. Project MCP files are excluded. Supported transports include stdio, Streamable HTTP and SSE with configured headers. Egri does not import interactive OAuth sessions.

Listing servers reads names and configuration revisions. **List tools** starts or connects to the selected server using the service account. Only enable trusted tools. A server can access data or modify state with that account's privileges. Calls can send information to external services. Egri checks configured grants again on each call. If a server's settings change, review its tools and save a new selection. Revoke all to remove a server from one scope. Revocation cannot undo completed operations.

For example, install [Firecrawl Local](https://github.com/firecrawl/firecrawl/tree/main/apps/local) separately on the host and configure the following entry. Set the command to its absolute path if needed. This example only allows public targets and disables Firecrawl Cloud. Grant just firecrawl_scrape to read public pages. Search requires a separate cloud setting.

```json
{
  "mcpServers": {
    "firecrawl": {
      "command": "firecrawl-local",
      "args": [
        "mcp",
        "--public-only"
      ],
      "env": {
        "FIRECRAWL_CLOUD": "off"
      }
    }
  }
}
```

Hosts where Claude Code cannot reach its WebFetch domain check can explicitly set `EGRI_WEBFETCH_PREFLIGHT=public` in the service environment. This replaces the CLI's remote reputation check for authorized assistant WebFetch calls with a local public address check. Only standard HTTP(S) URLs with a hostname and exclusively public DNS answers pass this check. This does not assess a site's reputation or pin later DNS resolutions. Use host egress controls for network isolation. The default keeps the CLI check. This setting does not grant web access or change other CLI sessions.

The private tools master switch controls owner access. Only the owner can opt in to networking in the read-only Bash sandbox. That setting gives commands access to local services and private networks. It can expose project contents. Fixed repository queries stay offline.

Egri lists the personal assistant’s permitted actions with short argument hints. Task dispatch uses the project and agent choices in the current request. For schedules and environment queries, the assistant can pass `help` as the action’s arguments to read its full schema without running the action. This can take another tool turn. Normal calls go directly to the existing validators. Detailed environment guidance requires a unique environment ID in the current message.

The personal assistant sends each task title once, separate from instructions and the user's words. With memory enabled, the assistant sends task references, titles and read-only flags first, then the selected conversation history. Completion and pause flags follow as lists of references, followed by retrieved memories and the current question. A change in status keeps the system prompt and task list stable. Providers decide how much of the common prefix to cache.

References are valid only for the current request. Egri answers status queries from live task records and checks permissions again before applying a change. Pausing follow-up does not interrupt a running job.

While the owner is watching an active assistant conversation, the workspace uses the existing task event stream to refresh its view. Concurrent notifications share a pending refresh. Periodic checks still work when the stream is unavailable. This does not start a new model request.

### Assistant replies and tools

The assistant writes the reply in Markdown. It can call tools in the same turn when it needs to act. Egri makes no separate model request to classify the question or repair the answer. A tool result can require a model continuation to finish the reply. Claude Code uses the scoped Skill interface. Compatible chat models use function calls.

| Tool | Availability and effect |
| --- | --- |
| `egri_memory` | Uses the current account’s private memory snapshot. References, evidence, permissions and the snapshot version are checked before committing a change. |
| `egri_task` | Tracks, pauses, resumes or checks the owner’s tasks. Web development still requires a permitted project and an explicit request. |
| `egri_privacy` | Requests a separate owner-only view of configuration or activity. The model never receives the report. |
| `egri_participate` | Proposes a reply to an unmentioned group message or decides to stay silent. Group rules have the final say. Missing or invalid decisions keep the assistant silent. |
| `egri_reply` | Selects a topic in automatic mode or cites discussion messages. A write request still goes through the original authorization flow. The tool cannot select a recipient. |
| `egri_topics` | Proposes new facts, corrections, merges and retirements for the current group or thread. A failed save rolls back the batch without discarding the answer. |
| `egri_repository` | Lets the assistant choose authorized repositories, versions and search terms during a direct group mention. It only reads approved Git snapshots. |
| `egri_sources` | Selects supporting passages from the current authorized code search. Egri checks references before attaching source paths. |

Direct group mentions and private questions share progress updates, including repository searches. Short replies can finish before a card appears. Longer replies update the same card with elapsed time, generated character counts and safe excerpts. Code excerpts wait for validated source selections. A clarification or ordinary reply can be sent without citations. Egri never treats a retrieved candidate as a citation for that reply.

In automatic mode, the assistant can move the answer into a topic. A visible progress card then points to the topic and the answer appears there once. Unsolicited group participation stays silent until the assistant decides to respond. Revoking access stops subsequent updates.

In a group, the assistant uses the current message, reply relationships, recent discussion and saved topics to interpret follow-ups from any member. It can answer without searching, inspect several authorized repositories or ask about a specific ambiguity. Each search checks access again. Search and citation tools run within the answer turn and can require a model continuation. There is no separate routing model. External network tools are unavailable after a repository lookup.

When both environment and source access are available, the assistant can check a live symptom against the implementation in the same turn. It chooses the evidence to collect and distinguishes a repository snapshot from a verified deployment revision. A status check alone does not require a code search. Environment and repository grants remain independent.

Repository searches prioritize exact error text and include nearby conditions within the existing excerpt budget. Whole-file secret scanning still applies. If the stricter message filter flags a file that passed scanning, only separately checked, complete functions with recognizable boundaries can be returned. Omitted lines retain their positions for citations.

### Long-term group topics

With group memory enabled, Egri stores topic summaries, decisions and open tasks locally across restarts. They have no age or count expiry. Enabling this version preserves existing notes but cannot recover notes already deleted. Recent platform messages still follow the separate group history settings.

Each question searches only the current bot, group and thread. A thread may use its directly linked opening message as read-only context. Private memory has its own storage and index. Egri ranks permitted records locally using the offline encoder, exact titles, keyword overlap and reply links. It sends at most eight candidates, including recent context for short follow-ups. Missing vectors are cached on demand. If the encoder is unavailable, text matching and reply links still work.

The assistant chooses which facts matter in the same answer turn. It can issue a final `egri_topics` call after the Markdown answer without another generation. No periodic summarizer or separate routing model runs. Changes refer to the numbers shown in that turn. Updates preserve a topic's title, merges consolidate related records, and forgetting requires evidence quoted from the current message. A stale, conflicting or out-of-scope change cancels the entire batch. The owner can page through all summaries, edit or delete them, or disable memory for a group to clear its records. Edits and deletions invalidate the corresponding vectors immediately.

With group context enabled, the assistant can also label useful repository searches. Only verified citations can leave a repository hint with versions, abbreviated commits, relative paths and symbol names. Hints contain no source excerpts, are checked against current access before retrieval and cannot be rewritten as ordinary group facts by the topic tool.

Private code searches retain separate, sender-specific hints in process memory for up to 30 minutes. Private hints never enter group discussions.

Direct mentions can receive plain answers without a routing call. Text that looks like a tool call has no authority. Older structured replies can supply an unambiguous display field only. An invalid optional update does not discard an independent, safe answer. Egri withholds ambiguous or private output and rechecks access before delivery. Upgrade independent consultation workers with the server so that they can return tool calls separately.

Memory recall and input caching measure different things. The memory trace shows which saved records were selected and used. The cache counter reports input tokens reused by the provider. A shorter task list can reduce both the number of tokens sent and the number reused. Compare uncached input and total tokens as well as the percentage.

Claude Code manages its own tool definitions and loads skill bodies when invoked. Egri does not intercept provider traffic. Token totals include cached input across model requests. Compare the assistant and development stages separately when the number of tool calls or verification stages changes. Cache hit rate is total cache reads divided by input tokens for requests that reported cache reads. A shorter run can have a lower rate if it skips a heavily cached follow-up. Compare uncached input (input minus cache reads), output and elapsed time as well.

Open the personal assistant’s capabilities and permissions panel to check effective tool availability. The owner can configure read-only shell access, local skills, scheduling, dispatch and context limits. Shell access requires a working isolation backend. A local skill can describe an action even when execution is unavailable. The environment tool also requires an [operator plugin](integrations.md) and an explicit environment identifier in the current request.

Source searches use approved commits. If an explicitly requested branch cannot be verified, Egri asks you to check the selection. Searches can follow exact HTTP paths and symbols across authorized repositories. A bounded in-memory index stores file metadata for up to 32 repositories and 60,000 files in total. Small updates use Git tree differences. Large changes and missing base commits rebuild the index. Each search reapplies exclusions and reads source from the selected commit.

Review local code using the repository permissions set in Egri. To review a merge request by link, configure a review provider. The server validates the repository and revision before reading code. A proposal can use a single agent or parallel read-only work with follow-up verification. Confirm the scope before approving. Review results return to the originating conversation.

Local and group access to [knowledge and skills](team.md) are separate. Confirm group visibility before sharing material. Personal conversations, internal activity and private tools must not be exposed through shared context.
