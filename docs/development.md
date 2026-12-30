# Developing Egri

Install Node.js 24 or later, Git and npm. Work on a clean checkout with a separate home directory when exercising authentication or CLI detection.

```sh
npm ci --include=dev
npm run build
npm test
```

The build runs TypeScript checks and bundles the web app. Unit tests use synthetic fixtures and temporary projects. With Chrome installed, run `node tests/appearance-browser.ts` and `node tests/sidebar-browser.ts` against the build. Keep all live-test flags unset. Live test programs may use credentials, external providers, SSH, or model quota. Run them only with explicit permission and disposable resources.

Use `npm run demo` to inspect the UI with in-memory data, or follow [native setup](configuration.md). For frontend development, `npm run dev` starts Vite and proxies API calls to port 3000.

## Before publishing

Review the exact files to be published, Git identities, tags, history and generated bundles. Exclude state directories, local configuration, keys, snapshots, screenshots and operator-specific plugins. Use reserved domains and synthetic data in examples. Review every secret scanner hit, including false positives from pinned model checksums.

Keep third-party copyright and license notices intact. Egri uses [MITNC-1.1](../LICENSE).

## Maintaining one codebase

Develop application changes on `main`. Keep site-specific integrations, credentials and deployment settings outside the checkout. Exercise the shared interfaces with synthetic fixtures. Publish the same tested commit to each installation. When only a site adapter changes, deploy that module independently and leave the application commit unchanged.

For a local check, run `node --test tests/integration-plugins.test.ts tests/identity.test.ts`. See [site updates](integrations.md#updating-a-site) for private module locations and [managed releases](releases.md) for activation and rollback.
