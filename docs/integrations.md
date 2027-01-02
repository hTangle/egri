# Optional server plugins

Egri starts without a review service, a gateway profile or an environment directory. Local Git inspection and ordinary sessions do not require these plugins. Only an operator can enable these providers. Keep implementation files and credentials in a separate, private location outside the repository and all agent worktrees.

Set the variables in the **server process environment** before launch. The native state file is read later. Each setting must be the absolute path to a regular `.mjs` file. On Unix the file must belong to the service account or root and must not be group or world writable. Keep the parent directories private too. Plugins run as trusted server code with full process privileges. Do not use untrusted modules or use top-level await. The process refuses invalid plugins. Unset the variable and restart when idle to disable one.

```sh
EGRI_REVIEW_PLUGIN="$HOME/.config/egri-plugins/review.mjs" npm run egri
```

## Merge request provider

`EGRI_REVIEW_PLUGIN` exports a lowercase DNS `host` and an asynchronous `readDiff({repo, number}, signal, summaryOnly)` function. Egri accepts only literal HTTPS links of the form `https://git.example.invalid/team/project/merge_requests/17` matching that exact host. The host also supplies the SSH repository origin. Use a read-only credential and a preverified SSH host key.

Provide a fixed, read-only API operation for the selected repository and number. Respect cancellation, use finite timeouts, bound response sizes, and avoid shell interpolation. A summary may omit patch content. The object returned to Egri follows this shape. Both revisions must be full Git commit IDs. Return the original paths and flag binary or truncated patches explicitly.

```js
({
  repository: { path: repo },
  merge_request: { Number: number, Title: title, ChangesCount: files.length },
  version: { Number: revision, SourceCommitId: head, BaseCommitId: base },
  range: { from: base, to: head },
  files: [{ Path: path, FromPath: oldPath, RawPatch: patch, IsBinary: false, Truncated: false }]
})
```

See the [validation and filtering code](../server/code/merge-request.ts). Workspace credentials, URL fragments and model-generated arguments must never determine the destination. Changing hosts requires finishing pending work first.

## Environment provider

Set `EGRI_ENVIRONMENT_PLUGIN` to a trusted operator module. To let a skill handle connections, use a module like this one.

```js
export const skill = 'sample-query'
export const script = 'read.sh'
export const transport = 'skill'
export const allowNative = true
```

Install the skill in `~/.claude/skills/<skill>/` with a `SKILL.md` and `scripts/<script>`. Review the script and its dependencies before approving them. The script runs as the service account and must resolve the exact requested ID, enforce access on the target, protect credentials and handle cleanup. Keep all executables outside untrusted worktrees. Store the reviewed script’s lowercase SHA-256 digest alone in `~/.config/egri/<skill>.skill.sha256` with mode 0600. Missing or changed approvals block execution. Do not automatically approve file changes.

An initial query requires permission and one explicit 24-character hexadecimal environment ID. Private queries always require this ID in the current message. Egri passes the bound ID and a validated read-only query as two separate arguments to the verified Bash script. The skill chooses how to connect and must execute the second argument intact, preserve stdout and return its exit status. Egri accepts one complete result between per-call markers, removes connection banners and filters sensitive output. A failed call cannot fall back to a direct connection. The script gets a private temporary HOME and TMPDIR for each call, with a minimal system PATH. Set the optional `scratchRoot` to an existing absolute directory for these temporary folders.

### Optional read-only commands

An installation without an environment plugin has no environment access. With skill transport, the operator can export a `readOnly` policy from the same server module. The assistant chooses the next command based on the evidence it receives. Egri accepts a single `command` string, binds the target independently and checks permissions before and after each read. The policy gets the scope (`owner` or `group`) and a `read` function that accepts an array of argument vectors, one per pipeline stage. For example, this policy exposes a clock query.

```js
export const readOnly = {
  description: 'Use date -u to read the time in UTC.',
  async execute(command, { read }) {
    if (command !== 'date -u') throw Error('unsupported operation')
    return read([['date', '-u']])
  },
}
```

The policy is trusted server code. Keep it self-contained in the reviewed file. Its description is visible to the model. Use a least-privileged account and enforce read access at the destination. Validate the executable, arguments, selected fields and any network destination before calling `read`. Never pass model text to a shell, interpreter or unvalidated program. Egri quotes arguments for Bash, but the policy must also prevent unsafe program options, writes and credential reads. Limit results at the source before Egri filters them. A successful command must perform at least one read.

For reusable data, `execute` also receives `snapshot(pipeline)`. Use it to filter a previously sanitized data set several ways in one turn. The cache belongs to the current action and target. Egri rechecks authorization on every use, labels reused evidence and discards snapshots on `fresh: true`. Keep using `read` for independent measurements and destination validation. Remove sensitive fields before transport and before filtering. Report which records were searched, omitted or truncated so the assistant can distinguish missing evidence from an absent event.

To restrict a sensitive operation to a subset of authorized rooms, a policy may check `groupKey`, a server-supplied SHA-256 digest of `JSON.stringify([botId, chatId])`. Never accept this key from the model. Deny room-specific access if it is missing. Log excerpts may contain business information even after masking. Review visibility separately from access to aggregate counts.

The module fingerprint is part of the group grant. After a policy edit, restart Egri, review the new scope and renew the group grant. An active turn cannot pick up a replacement module. Command policies replace the built-in query catalog for both scopes and cannot be combined with `groupProbePaths` or `groupDiagnostics`.

### Legacy registry adapters

Existing modules without a transport setting keep their previous connection checks and approvals. This mode exports `skill` (a lowercase skill name), `script` (a shell script basename), and `async resolveTarget(id, signal, request)`. An optional `label` can name the site in an explicit environment ID request. If an existing installation has a custom boolean permission key, `permissionAlias` maps it to `environment` in the assistant settings while retaining the stored key for rollback. The optional `allowNative` flag defaults to false. Install the matching skill with a `SKILL.md` file and a `scripts/<script>` file in the operator's local Claude skills directory.

The request function has the standard fetch signature. Use a fixed trusted directory endpoint, reject redirects and respect the abort signal. Return a single record in the following shape.

```js
({ code: 0, count: 1, data: [
  { env_id: id, deploy_machine: 'node.example.invalid', shell_user: 'reader', ssh_port: 22 }
] })
```

The owner’s private assistant can access this tool only with the personal environment permission and a unique 24-character hexadecimal ID in the current request. Egri builds a fixed read-only query, verifies the local script's target and query in a sandbox, and uses strict SSH host verification. The script receives the ID and query as positional arguments. Its lookup uses `curl`, and it must construct `ssh -p PORT USER@HOST COMMAND`. See [environment queries](../server/assistant-environment.ts) for the exact contract.

Leave native mode disabled unless the operator reviewed the entire script and its connection behavior. Native mode additionally requires the owner-only checksum file `~/.config/egri/<skill>.sha256` and runs the approved script with its own SSH settings. A changed checksum blocks the call. Group members never receive the script or its instructions.

### Read-only group queries

When native mode and the script pin are configured, the owner can grant group queries from **Local Skills → Configure group queries**. A legacy document grant or a bulk selection cannot enable this capability. It inherits the skill defaults for current and future enabled groups. Additional group exclusions survive disabling access. A new script fingerprint requires a new grant.

Mention the assistant and supply one environment ID in the first request. When both group history and memory are enabled, a successful query records the target separately from the assistant’s notes. Further mentions in that group thread can reuse it. In an unthreaded conversation the binding is specific to the sender. A thread rooted at the original request or the assistant’s confirmed answer can carry the binding forward. An explicit switch replaces it. Ambiguous targets require clarification. Previous chat text alone cannot establish access, including messages from before this feature was installed.

Each operation checks the current group grant, exclusions and script fingerprint before and after use. Revoking the grant, disabling context or memory, or excluding the room clears its bindings. Changing the transport, script, command policy or custom diagnostics requires renewed approval.

#### Built-in queries for adapters without `readOnly`

The assistant can choose host and service status, pod placement, node capacity, event summaries and log counts. Raw logs stay on the target.

For a specific namespace and pod, `checks` discovers eligible HTTP probes. `probe` sends read-only GETs and returns only the container, probe kind, path, status code and elapsed time. Checks require a running pod with a separate private IPv4 address and a declared HTTP probe without a host override or custom headers. They never follow redirects. Missing coverage is reported without guessing a port or URL. A single status sample does not establish the pod’s readiness condition.

An operator can export these optional settings from the reviewed environment adapter. Both settings affect the group grant fingerprint.

```js
export const groupProbePaths = ['/healthz', '/readyz']
export const groupDiagnostics = { availability: ['events', 'probe', 'logs'] }
```

`groupProbePaths` replaces the default list of `/healthz`, `/readyz`, `/livez`, `/health` and `/ready`. A path must also be declared on the live pod. Each entry in `groupDiagnostics` combines unique steps from `checks`, `probe`, `events`, `placement` and `logs`. The assistant can select a named diagnostic or choose individual operations as it gathers evidence. Only the server resolves the destination and builds commands. Changes still require owner review and never run through this tool.

The [test fixtures](../tests/fixtures) demonstrate the module exports with synthetic data. They are for offline testing only.

## Gateway profile

Use `EGRI_GATEWAY_PLUGIN` when the local gateway already has a provider name. The module exports `provider`, a short lowercase identifier. OpenCode selects that local provider and Codex uses the provider identifier prefixed with `egri_`. Both still require the configured loopback gateway. A profile cannot change the endpoint or select a different fallback model.

An existing installation can supply optional mappings. `sessionAlias` identifies the stored Codex model field, `modelSetting` names the existing model setting and `usage` holds an `enabledSetting` flag and an absolute JSONL `file` path. Only a flag value of `1` enables the file. Explicit Egri settings take priority, including an empty setting that disables the corresponding feature.

```js
export const provider = 'sample'
export const sessionAlias = 'codexSampleModel'
export const modelSetting = 'EGRI_PRIVATE_SAMPLE_MODEL'
```

## Updating a site

Keep operator modules in a protected directory outside the checkout and release tree. Set their absolute paths once on the service. A user service can use a drop-in like this.

```ini
[Service]
Environment="EGRI_REVIEW_PLUGIN=%h/.config/egri/plugins/review.mjs"
Environment="EGRI_ENVIRONMENT_PLUGIN=%h/.config/egri/plugins/environment.mjs"
Environment="EGRI_GATEWAY_PLUGIN=%h/.config/egri/plugins/gateway.mjs"
```

Remove lines for unused plugins. Reload service definitions after changing them. Restart only when idle. Check plugin imports against a test instance with temporary state first. Keep the same paths across upgrades and keep the previous modules available for rollback. A site that uses storage aliases should retain those mappings while its data still uses them. Back up private modules and service settings separately from application snapshots.
