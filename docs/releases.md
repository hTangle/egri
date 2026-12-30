# Managed releases

For a new installation use [native setup](configuration.md). The optional Linux release commands require an existing user service `egri.service`, `~/.local/opt/egri/current` pointing to `releases/<version>`, matching release manifests, `~/.local/state/egri`, and working local and public health checks. Review [host.ts](../ops/host.ts) and [service.ts](../ops/service.ts) before use. The managed layout expects the backend on port 43278 and a proxy on 43277. Use a trusted SSH destination with a verified host key.

Run `npm run release -- status user@example.invalid` first. Substitute your actual destination. Use `drill` to test the upgrade in an isolated service, `backup` to capture state and `verify` with the backup name to verify it. `restore` creates a separate recovery directory. Inspect the recovered database before making any manual changes.

To validate changes before switching a busy installation, use `npm run release -- stage user@example.invalid` from a clean commit. This builds, tests and prepares a candidate without restarting the service. Check your private plugins with isolated settings against that candidate. Run `npm run release -- activate user@example.invalid` from the same commit once idle. Activation verifies the candidate and the current baseline, checks active work again, and creates a backup before switching. It refuses a stale baseline.

`deploy` combines these steps and builds from a clean committed tree. The service must be idle for a switch. Check active jobs and wait for them to finish. `rollback` takes the immediate previous release name. Keep application rollback separate from data restoration so later work is preserved. Never publish backups or service configurations.

The release payload contains the application and its public runtime assets. [Operator plugins](integrations.md#updating-a-site) stay on the host and load at startup. If a candidate omits the optional local memory encoder, the installer can retain the three files from the previous release after checking them against the candidate’s pinned hashes. A mismatched file blocks the switch.
