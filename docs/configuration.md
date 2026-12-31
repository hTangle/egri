# Configuration and startup

For a personal workspace, start Egri on the machine that holds your projects and CLI credentials. The same commands work on a Mac and on a Linux development server.

## Choose a startup command

Run commands from the Egri project root. Install dependencies with `npm ci --include=dev` first. Building the web app requires TypeScript and Vite, even when `NODE_ENV=production`.

| Goal | Command | Default address | Configuration |
| --- | --- | --- | --- |
| Use local coding agents and the personal assistant | `npm run egri` | [127.0.0.1:43277](http://127.0.0.1:43277) | Creates `~/.egri-native/.env` on first launch |
| Start an existing native build | `node server/native.ts` | [127.0.0.1:43277](http://127.0.0.1:43277) | Same private data directory as `npm run egri` |
| Explore sample sessions | `npm run build && npm run demo` | [127.0.0.1:3000](http://127.0.0.1:3000) | Automatic demo login, in-memory data, loopback only |
| Run a separate hub and workers | [Split deployment guide](server-setup.md) | [127.0.0.1:3000](http://127.0.0.1:3000) | Project-root `.env` and separate worker files |

The native workspace runs independently of a hub, workers, and Feishu. Run `npm run setup` only when preparing a split deployment. Each installation has its own administrator key.

## First launch

Use the account that will run Egri. Check the tools available in that account’s terminal.

```bash
node --version
npm --version
git --version
```

Use Node.js 24 or later. Node runs the server’s TypeScript files directly and provides SQLite. The first install needs access to the npm registry and platform-specific packages. Install dependencies on the target OS and CPU architecture.

```bash
npm ci --include=dev
npm run egri
```

On macOS, `bash start-egri.command` checks the prerequisites, installs missing dependencies, and runs the same build and server. After a lockfile change, rerun `npm ci --include=dev` in an idle checkout.

1. Open the URL printed by the server. Open the private configuration file it names and paste only the value of `ADMIN_KEY` into the login form. Keep this key out of chat and logs.
2. On first launch, Egri creates a Git playground next to its data directory. The default is `~/.egri-native-playground`. You can inspect the workspace before setting up a coding CLI.
3. To run a task, sign in to a supported CLI on this machine. Make sure the service account can find the executable on its `PATH`. Restart Egri after installing a CLI. Check the startup list, then open a coding session in a trusted project.

The startup list shows detected executables. Authentication, model access, and billing depend on the selected CLI and provider.

### Choose projects

With no arguments, Egri restores the playground and previously selected directories that are still accessible. On macOS, use the folder picker to add a project. To start with specific existing directories, pass one quoted path per project.

```bash
npm run egri -- "$HOME/work/project-one" "$HOME/work/project-two"
```

Keep the Egri checkout and its private data directory separate. A project cannot contain either directory or sit inside one. For example, if Egri lives in `~/work/egri`, choose `~/work/my-app` as the project and keep the default data directory.

### Run on a development server

Run the native workspace on the server using the same steps. From your computer, forward a free local port to the server’s loopback address. Replace `user@server` with your SSH destination.

```bash
ssh -NT -o ExitOnForwardFailure=yes -L 127.0.0.1:43280:127.0.0.1:43277 user@server
```

Keep the tunnel open and visit [127.0.0.1:43280](http://127.0.0.1:43280). Use the server’s administrator key. If you also run Egri locally, use a separate browser profile to keep login cookies apart. Closing the browser or tunnel leaves tasks running while the server process stays online.

For a service manager, build once with `npm run build`, set the working directory to the Egri checkout, and run `node server/native.ts`. Use the intended account’s home and CLI search path. A prebuilt installation can use `ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev` on Linux. Egri uses the bundled CPU runtime for local memory search. The release installer sets this flag to skip the optional GPU download. You can also set it when installing development dependencies. Rebuild the UI when the source changes.

## Upgrading Egri

Finish active work and stop the native server and device client. Back up the entire private state directory, including hidden files. Install the new checkout separately, run `npm ci --include=dev` and `npm run build`, and start it with the same Egri settings. Never run two copies against the same database. See [managed releases](releases.md) for an existing systemd installation.

## Native settings

Set these variables in the launching shell or service manager. The native server reads them before opening its private configuration file.

| Variable | Default | Purpose |
| --- | --- | --- |
| `EGRI_NATIVE_HOME` | `~/.egri-native` | Private state directory. Use a writable absolute path outside the checkout and projects. |
| `EGRI_NATIVE_PORT` | `43277` | Web and API port on `127.0.0.1`, from 1024 through 65535. |
| `EGRI_NATIVE_PROJECT_INPUT` | Off | Set to `1` to let the owner enter server paths in the browser. Explicit project arguments disable this text input. |
| `EGRI_CODEX_BIN` | Automatic | Absolute path to a Codex executable. An explicit override must report `codex-cli` version 0.154.0 or later. |
| `EGRI_DEVICE_PORT` | `0` in a source checkout | Optional loopback port for paired devices. Use a distinct free port. Managed Linux releases default to `43279`. |
| `EGRI_GATEWAY_PLUGIN` | Off | Absolute path to a trusted [gateway profile](integrations.md). |
| `EGRI_REVIEW_PLUGIN` | Off | Absolute path to a trusted [review provider](integrations.md). |
| `EGRI_ENVIRONMENT_PLUGIN` | Off | Absolute path to a trusted [environment provider](integrations.md). |
| `EGRI_DEVICE_MODEL` | Unset | Set on the executing host to enable [paired device tasks](multi-machine.md). |
| `EGRI_GATEWAY_PORT` | `3425` | Local gateway port for explicitly routed Codex and OpenCode requests on `127.0.0.1`. |
| `EGRI_CLI_REUSE` | Enabled | Set to `0` to disable idle CLI reuse for coding sessions and personal assistants, including empty group standbys. |

For example, start a separate workspace with its own login and saved sessions.

```bash
EGRI_NATIVE_HOME="$HOME/.egri-lab" EGRI_NATIVE_PORT=43477 npm run egri
```

Only one process can use a state directory at a time. Changing the port alone keeps the same state. A new state directory still uses the same operating system account and CLI credentials.

### Personal assistant process lifetime

The native workbench can keep up to four idle assistant processes, separate from coding sessions. Set idle process retention to zero in timeout settings to disable reuse. Idling never sends a keepalive prompt. A release drains idle processes without cancelling active work.

A direct conversation can continue in memory only when the selected history matches the prior turns exactly. Egri compares the owner, channel, bot, conversation, permissions, effective model, prompt, task and memory projections, and staged skill definitions before sending the next message. Changed or deleted memories, withdrawn grants, and history filtering can force a fresh process. Tool calls, file attachments, scheduled work, project lookups and private reviews do not leave a reusable turn. The visible transcript remains available after permissions change. Revoking personal tools excludes earlier messages from subsequent history retrieval.

Group requests never inherit a used conversation. An empty standby is scoped to the bot, group, topic and sender. It accepts its first user message only after current access checks. Unused standbys expire under the same idle policy.

Open the conversation details on the right to see that session’s native background jobs, separate from ordinary tool calls. Each row shows elapsed time and a safe tool caption when available. Select a row to view its details and available output. The task center also shows the live count. Only the owner can query aggregate activity.

Parallel child agents appear individually. A child that has not emitted public text yet can have an empty preview. Opening a preview never starts a model call. Egri keeps child replies separate from the main answer and records the available result on the corresponding execution step. Previews exclude reasoning and raw child prompts.

- Claude Code supplies native task events and command output on request. Egri associates each child’s public messages with the tool call that launched it.
- Codex uses app-server command events. A command still open when the model resumes or ends its turn remains active until its terminal event. Egri tracks direct children created by the current turn and ignores an initial idle event during launch. In ordinary development sessions, command approvals in a child are tied to the exact thread, turn, command and project directory. The output preview includes only data the CLI has streamed to Egri.
- OpenCode v2 can finish the ACP prompt while commands or child agents continue. Egri observes the matching session and project in the local OpenCode job database read-only. It checks the parent session before reading child output and waits for queued results to reach the session and the native continuation to become idle. This requires access to the same OpenCode data directory and a compatible job schema. Wrappers that redirect XDG_DATA_HOME privately can prevent detection.

For local development sessions, open task details to request the latest available output. Codex and OpenCode command previews keep up to 8 KiB. The browser cannot supply a file path or CLI identifier. A page refresh reconnects to the running session. The CLI remains reserved until tracked work ends, so queued turns wait. Explicit cancellation, a CLI crash or a forced service restart can still end the job. Detached programs outside the agent protocol are not inventoried.

Input history uses the current conversation's loaded text messages, including queued web inputs. It skips attachments and external messages. The arrow keys only start browsing from an empty input, and restoring text never sends it.

### Private configuration file

The native server reads `.env` inside `EGRI_NATIVE_HOME`. Keep the generated `ADMIN_KEY` when adding settings. Restart only after active work has finished.

| Setting | When to use it |
| --- | --- |
| `ADMIN_KEY` | Generated on first launch. A replacement must contain 32–300 characters with no leading or trailing whitespace. Changing it invalidates existing administrator logins. |
| `MODEL_URL`, `MODEL_NAME`, `MODEL_KEY` | Optional team chat backend. Set the API base URL including its version and the model name together. Egri appends `/chat/completions`. Supply a key if required. Coding sessions use their own CLI configuration. |
| `EGRI_PRIVATE_GATEWAY_MODEL` | Optional fixed model for assistant dispatch to Codex and OpenCode. Use a local Responses API endpoint for Codex. Configure the `gateway` provider in OpenCode with the matching loopback URL ending in `/v1`. |
| `EGRI_GATEWAY_USAGE_FILE` | Optional absolute path to a compatible local JSONL usage log for compression diagnostics. Leave unset for standard CLI usage. |
| `BOT_WORKER_KEY` | Optional separate consultation worker. Use a distinct secret of at least 32 characters and configure the worker with the same key and the workspace URL. |

Keep the state directory private. It includes the SQLite database `egri.sqlite`, login configuration, and potentially `platform.key` and device identities. Back up the whole directory while the service is stopped. Back up projects and CLI history separately.

## Optional capabilities

| Capability | Requirement |
| --- | --- |
| Native coding sessions | Install and authenticate the CLI you want to use. Check `claude --version`, `codex --version`, or `opencode --version` under the service account. |
| Personal assistant | Install and authenticate Claude Code. Read-only shell queries also require a working system sandbox. |
| Interactive terminal | `/bin/bash`, `/usr/bin/python3`, and a working sandbox. Egri uses `/usr/bin/sandbox-exec` on macOS and Bubblewrap (`bwrap`) on Linux. |
| Local semantic memory search | Run `npm run setup:memory` to download and verify the retrieval model in `data/bge-small-zh-v1.5/` under the checkout. Keyword search works without it. |
| Additional coding agents | Put trusted [ACP plugin configurations](acp-plugins.md) in the state directory’s `agents/` folder. |
| Feishu | Configure the app and message handler in the workspace. See [Feishu setup](../LOCAL.md#从页面接入办公平台) for events, permissions, and account binding. |

## Check a running instance

```bash
curl -fsS http://127.0.0.1:43277/health
curl -fsS -o /dev/null http://127.0.0.1:43277/
```

The first check should return `{"ok":true}`. The second checks that the web page is available. Adjust the port for your instance.

| Symptom | What to check |
| --- | --- |
| `tsc` or `vite` missing | Install with `npm ci --include=dev` before building. Keep platform-specific optional packages enabled. |
| API healthy, home page missing | Run `npm run build` from the project root and restart when idle. `npm run dev` starts only Vite and proxies `/api` to port 3000. |
| Login fails or sessions look empty | Check the startup URL, state directory, key file, and browser profile. Native and split installations have separate accounts and databases. |
| Port or state directory in use | Reopen the existing workspace. For an independent instance, choose both a different port and a different data directory. Leave the existing lock file in place. |
| Unix socket fails with `EINVAL` | Keep the resolved state path short, especially on macOS. If a test or a tool fails under a deeply nested `TMPDIR`, retry with a shorter private temporary directory. |
| CLI works in a terminal but is missing from Egri | Compare the service account, `HOME`, and absolute `PATH` entries with the terminal. A shell alias alone cannot launch an agent. |
