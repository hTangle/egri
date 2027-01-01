<h1 align="center">
  <img src="public/egri.svg" width="42" height="42" align="absmiddle" alt="">
  Egri
</h1>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center">
  <strong>A self-hosted workspace for Claude Code, Codex, and OpenCode.</strong><br>
  Run coding agents on your own machines. Review changes in your browser and approve commands from your phone.
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#on-your-phone">Mobile</a> ·
  <a href="#personal-assistant-and-feishu">Feishu</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="https://github.com/hTangle/egri/releases">Releases</a>
</p>

![Egri shows the conversation about a missing day in a CSV export, the proposed regression test command, and the Git diff side by side.](docs/assets/egri-workspace.png)

**Why is the last day missing from the CSV?** In this example, Codex traces the bug to a midnight cutoff. You can inspect the patch in `range.ts` and decide whether to let the agent run the regression test.

## On your phone

Run Egri on a [development server](docs/configuration.md#run-on-a-development-server) your phone can reach. Open the same workspace in your mobile browser to approve a command, check which tasks need attention, or compare token usage across agents. Connect Feishu to receive questions and results in a private chat.

<p align="center">
  <a href="docs/assets/egri-approval-mobile.png"><img src="docs/assets/egri-approval-mobile.png" width="32%" alt="Approve or deny a single test command in the mobile conversation"></a>
  <a href="docs/assets/egri-tasks-mobile.png"><img src="docs/assets/egri-tasks-mobile.png" width="32%" alt="Track pending, running, paused, and completed tasks in dark mode"></a>
  <a href="docs/assets/egri-usage-mobile.png"><img src="docs/assets/egri-usage-mobile.png" width="32%" alt="Compare 30 days of token usage by agent and check the cache hit rate"></a>
</p>

*Screenshots show the running Egri web app with sample projects, conversations, and usage data.*

## Quick start

Install Git on macOS or Linux. To run coding tasks, install and sign in to Claude Code, Codex, or OpenCode under the same account that runs Egri. The personal assistant requires Claude Code.

**Portable download.** For [releases](https://github.com/hTangle/egri/releases) with an `egri-portable.zip` asset, extract it into a writable folder. On macOS, double-click **Start Egri.command**. On Linux, open the extracted `Egri` folder in a terminal and run `./egri`. Keep the terminal open while Egri is running.

The first launch installs runtime dependencies over the network. Egri uses Node.js 24+ and npm if available. Otherwise it downloads and verifies a private copy inside the extracted folder on macOS and glibc Linux (x64 or arm64). Subsequent launches reuse the installation. To upgrade, wait for running tasks to finish, press Ctrl+C and launch the new version from a fresh folder. Keep `~/.egri-native` for your history and settings.

**From source.** Install Node.js 24+ and npm, then run the following commands.

```bash
git clone https://github.com/hTangle/egri.git
cd egri
npm ci --include=dev
npm run egri
```

On macOS, you can use `bash start-egri.command` in the cloned directory to install dependencies and start Egri. This builds the workspace from source. Use `npm run setup` only for a [separate hub and workers](docs/server-setup.md).

**Sign in and start a session**

1. Open [http://127.0.0.1:43277](http://127.0.0.1:43277). Sign in with the `ADMIN_KEY` that Egri writes to `~/.egri-native/.env` on first launch.
2. Create a session, choose a trusted project directory, and select an available agent. For a first run, you can use the separate playground directory.
3. Try asking, “Read the project structure and tell me how to start the app and run the tests. Leave all files unchanged.” Expand the execution steps to see which files the agent read and what it found.

**Interface language.** Egri uses the first supported language in your browser preferences, with English as the fallback. Switch languages on the sign-in page or under **Settings → Appearance → Language**. Your choice stays in this browser. Choose **Browser default** to follow the browser again. See [Adding an interface language](docs/development.md#adding-an-interface-language) to contribute a translation.

**Just exploring?** After installing dependencies, replace `npm run egri` with `npm run build && npm run demo` and open [the demo](http://127.0.0.1:3000). It uses sample data in memory. You can explore it without signing in to an agent or connecting Feishu.

### Where your work runs

Egri listens on the loopback interface by default. Tasks can continue after you close the browser as long as the service and execution machine stay online. Egri stores sessions, configuration, and task records on the host. Model requests follow the selected CLI’s provider settings.

When you connect another device, you can grant access per project to list sessions, read conversations, or run tasks.

## From a question to a verified fix

> A teammate shares a screenshot in a group chat. “Why is the last day missing from the exported report?”

1. **Investigate.** Your teammate mentions the bot. The assistant uses the screenshot, recent discussion, and code the group can access to trace the date filter. Follow the commit and line references to check the implementation.
2. **Request a fix.** In your own private web consultation, ask the personal assistant to fix the date range in a named project and test month and year boundaries. A clear request for one registered project starts development automatically. In your private Feishu chat, approve the launch first.
3. **Handle decisions.** The task center shows development, verification, and any repairs. You can answer questions or approve individual tools when the agent needs your input.
4. **Get the result.** The assistant checks the verification commands against the execution log. If a check fails, it can repair the change and test again. The verified result goes back to your original conversation. You decide what to share with the team.

## Coding workspace

### Work with multiple agents in one project

Organize sessions by project and device, pin active work, or search by title, directory, and model. Start a new conversation or import a session from your CLI history and pick up where you left off.

Choose the agent, model, reasoning effort, and permissions for each session. Available controls depend on the CLI. Egri can remember your choices for new sessions. Claude Code sessions can also use a separate model for context compaction.

### Follow and guide a running task

- **[Task recovery](docs/runtime.md#recovering-an-interrupted-coding-turn).** After a restart or CLI exit, Egri checks the workspace and can continue a local coding turn once. Pending approvals and uncertain results pause recovery.
- **Live output.** Read responses as they stream in. Expand individual steps to see tool inputs, command output, elapsed time, and approval decisions.
- **Long-running commands.** Session details show elapsed time, the last observed activity and what the agent is waiting for. Native tool calls and background jobs protect quiet work. On Linux, Egri checks for a live subprocess before stopping a silent shell command. Output beyond the preview limit still counts. Check **Settings → Timeouts** for the workspace idle window and detected user-level CLI overrides. The CLI, model provider and network can still enforce their own limits.
- **Native CLI timeouts.** In **Settings → Timeouts → Native CLI**, leave a field blank to inherit its CLI value. Overrides apply from the next local coding turn. Claude Code supports default and maximum command durations and subagent inactivity. Codex supports the background terminal poll window and MCP execution for enabled servers in the user config. A poll ending does not stop a command. OpenCode v2 supports the default MCP execution duration, subject to server overrides and existing inline settings. Egri leaves global files, approvals, access grants and connection safeguards unchanged.
- **Background tasks.** The conversation’s right-hand details panel lists its native background jobs from Claude Code, Codex and OpenCode. Select a job to check its status and latest available output, including separate results for parallel child agents. Reading output does not call a model. Egri keeps the CLI alive after the main reply and pauses the inactivity timer while tracked work continues.
- **Input history.** Press ↑ in an empty composer to recall the last message you sent in this conversation. Use ↑ and ↓ to browse earlier and later entries. Going past the newest entry clears the field. Edit the text before sending.
- **Follow-up instructions.** Queue a message for the next turn or steer the current turn when the agent supports it. You can interrupt an individual turn at any time.
- **Change inspection.** Open **View Git** to compare branches and tracked changes across the project and its immediate Git subdirectories, including linked worktrees whose main repository is in the same workspace. Filter by repository or show only changes. Browse files, open an interactive terminal, and reference file paths in the conversation. Session details collect links to related merge requests.
- **Code review.** Review local changes, or use an optional [review provider](docs/integrations.md) for merge requests. For complex reviews, multiple agents can investigate in parallel with read-only access, cross-check findings, and consolidate their conclusions.
- **Extensions.** Discover and use local skills, MCP tools, and slash commands. Connect additional coding agents through a local Agent Client Protocol (ACP) configuration file.

### Preview documents and prototypes as you work

Open Markdown files, images, and single-file HTML prototypes beside the conversation. Drag the divider to resize the preview. It refreshes when the agent saves a change. For more room, open the preview in a separate browser tab while signed in.

Share an image or prototype with an expiring link. Anyone with the link can view a snapshot of that file. The link gives no access to the project directory, conversation, or later revisions. You can revoke it at any time.

## Personal assistant and Feishu

Choose your assistant’s default model, personality, and reply policy. The **Capabilities and permissions** panel shows which tools the assistant can use and lets you adjust read-only command timeouts, tool output limits, and how much conversation history it can retrieve.

Use **Web access and MCP** to enable search, web page reading or specific [local MCP tools](docs/runtime.md#assistant-permissions) separately for your private chats, group questions and scheduled assistant runs.

| Where you work | What you can do |
| --- | --- |
| Web chat | Analyze screenshots, files, and code. Track follow-ups and turn a reply into an editable coding task. |
| Feishu direct messages | Describe a task or send a link supported by your review provider. Review the assistant’s choice of project and agent, approve the task, and receive further approval requests and results in the same chat. |
| Feishu coding threads | Connect one private thread to one coding session. Sync starts when you enable it and includes only new messages. Replies go back to that session. |
| Feishu groups | Answer questions, summarize discussions, and consult authorized documents and committed code. Set a default level of participation and override it for individual groups. |

### Memory, knowledge, and skills

Private memory belongs to an account and an assistant. It carries over when you change models or start another conversation with that assistant. Inspect, correct, or delete preferences, project responsibilities, and lessons learned. Turn a useful procedure into a reusable private skill. Each group has its own separate memory.

Import Markdown and plain text into the knowledge base. Owners can publish, unpublish, and roll back content directly. Teams can require a review before publication. Set private and group access separately for knowledge and skills. You can share with all enabled groups by default and exclude specific groups.

Code access in group chats is read-only. Pin a repository to a commit or follow a local or remote branch. Sharing a local skill with a group makes its instructions and reference documents available without granting permission to run its scripts.

When default repository access is enabled, put an empty `.egri-private` file at a repository root to exclude it locally. See [assistant isolation and access logs](docs/runtime.md#assistant-isolation-and-access-logs).

## Task center

Track follow-ups, coding tasks, approvals, verification runs, and schedules in one place. Filter by status, source, or keyword, then open a task to return to its original conversation.

- **Task tracking.** Ask the assistant to remember a task and check its progress from another conversation. Pausing tracking leaves the underlying work running.
- **Verification and replies.** With development dispatch enabled, the personal assistant follows your fix or feature request through testing, repair, and a reply. Automatic turns use your model budget. You can also track a task without authorizing work, then review and send a development draft yourself. See [task execution and limits](docs/runtime.md#following-a-task).
- **Follow-up.** See live tool counts, reported tokens and stalled runs. After you read a handoff notice, the workspace can remind you once if the same action is still pending. Choose 15 minutes, one hour (default), four hours or off in task notifications. This uses task events and a local timer with no model calls.
- **Notifications.** See what needs your attention in the workspace. Enable private Feishu notifications for progress, failures, and results even when your browser is closed, or limit them to failures and requests for action.
- **Schedules.** Tell the assistant what to run and when in an authorized Feishu direct message or coding thread. Use the workspace to inspect past runs, pause a schedule, or cancel it.
- **Token usage.** Explore input and output tokens, cache hit rates, and usage trends by time, model, agent, and message source. Egri flags incomplete usage reports and counts cached tokens only once.

## Architecture

![The web workspace and Feishu bot connect to one Egri service. Its personal assistant, agent runtime, and task center share SQLite. The runtime communicates with local coding agents or a paired device over SSH.](docs/assets/egri-architecture.png)

In the default setup, one Node.js process coordinates the workspace. Coding agents run on the machine that holds the project. Pairing another device is optional, and you choose which projects it shares.

## Documentation

See [Configuration and startup](docs/configuration.md) for project paths, optional dependencies, server access, and troubleshooting. Some guides are in Chinese.

| Topic | Guides |
| --- | --- |
| Getting started | [Local setup](LOCAL.md) · [Feishu setup](LOCAL.md#%E4%BB%8E%E9%A1%B5%E9%9D%A2%E6%8E%A5%E5%85%A5%E5%8A%9E%E5%85%AC%E5%B9%B3%E5%8F%B0) |
| Coding sessions and extensions | [Agent runtime](docs/runtime.md) · [ACP plugins](docs/acp-plugins.md) |
| Assistant and team settings | [Capabilities and permissions](docs/runtime.md#assistant-permissions) · [Knowledge and skills](docs/team.md) |
| Devices and deployment | [Multiple machines](docs/multi-machine.md) · [Separate hub and workers](docs/server-setup.md) |
| Development | [Architecture](docs/architecture.md) · [Server plugins](docs/integrations.md) · [Contributing](docs/development.md) |

## License

Egri is available under the [MIT + No Capture License 1.1 (MITNC-1.1)](LICENSE). Third-party code with its own license notices remains subject to those terms.
