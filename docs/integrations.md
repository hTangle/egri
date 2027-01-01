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

`EGRI_ENVIRONMENT_PLUGIN` exports `skill` (a lowercase skill name), `script` (a shell script basename), and `async resolveTarget(id, signal, request)`. An optional `label` can name the site in an explicit environment ID request. If an existing installation has a custom boolean permission key, `permissionAlias` maps it to `environment` in the assistant settings while retaining the stored key for rollback. The optional `allowNative` flag defaults to false. Install the matching skill with a `SKILL.md` file and a `scripts/<script>` file in the operator's local Claude skills directory.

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

The current message must mention the assistant and specify one environment ID. The server binds the ID, validates the registry target and checks the actual SSH arguments against a fixed query. The native adapter can prepend a literal PATH and use its reviewed host-key, known-hosts and log-level options. Groups can check host and service status, pod placement, node capacity and pod event summaries. Log queries return remote aggregate counts only. There is no shell input, arbitrary host selection, file or credential access, or write operation. Grant access only if group members may see these details for environments reachable by the adapter.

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
