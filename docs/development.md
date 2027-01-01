# Developing Egri

Install Node.js 24 or later, Git and npm. Work on a clean checkout with a separate home directory when exercising authentication or CLI detection.

```sh
npm ci --include=dev
npm run build
npm test
```

The build runs TypeScript checks and bundles the web app. Unit tests use synthetic fixtures and temporary projects. With Chrome installed, run `node tests/appearance-browser.ts` and `node tests/sidebar-browser.ts` against the build. Keep all live-test flags unset. Live test programs may use credentials, external providers, SSH, or model quota. Run them only with explicit permission and disposable resources.

Use `npm run demo` to inspect the UI with in-memory data, or follow [native setup](configuration.md). For frontend development, `npm run dev` starts Vite and proxies API calls to port 3000.

## Build the portable workbench

Run `npm run package` with `zip` installed. The output is `artifacts/egri-portable.zip` and its SHA-256 checksum. The archive contains the production UI, compiled native server, runtime helpers, launchers, license and npm manifests. It excludes local data, agent binaries and installed dependencies.

Run `npm run test:package` with Chrome and `unzip` available to rebuild and test installation, browser login, restart and helper paths under an isolated home. Run once with an empty npm cache to check registry access. When changing the fallback Node.js version in `ops/portable/egri`, update all four SHA-256 values from the matching Node.js release and check both launcher paths.

## Adding an interface language

Egri uses Simplified Chinese UI strings as message keys. The [English catalog](../src/locales/en.ts) lists the keys and provides fallback text. The sign-in screen and Settings use the same [language registry](../src/locales/index.ts).

1. Add a file under `src/locales/`. Copy the keys you want to translate from `en.ts`. For example, `fr.ts` could start with one label.

   ```ts
   export const french = { 登录: 'Se connecter' }
   ```

2. Import the catalog in `src/locales/index.ts` and add one entry to `locales`.

   ```ts
   fr: { name: 'Français', tag: 'fr-FR', messages: french },
   ```

   Use a stable, canonical BCP 47 identifier for the entry key. The picker displays the language’s own name. The tag sets the document language and local date and number formatting. A generic key such as `fr` matches regional variants. A more specific key such as `fr-CA` takes precedence for that region.

3. Run `node --test tests/i18n.test.ts` and `npm run test:language`. Check the new option on the sign-in page and in Settings, then verify both manual selection and browser detection. The language packs ship with the frontend build.

In a component, call `tr('给 {0} 发送消息…', name)` on UI text. Keep numbered placeholders intact. Translations can reorder them. Keep user content, paths, API values and commands unchanged. When a translation is missing, Egri tries English and then the original key. The offline page uses the last displayed language when browser storage is available.

## Continuous integration

Pull requests, updates to main and beta tags run a redacted Gitleaks history scan, a clean installation, type checks, a production build, unit tests and browser checks. The browser tests use temporary projects and local fixtures. They require no model credentials. The two entries in `.gitleaksignore` refer to public tokenizer checksums in the original import, scoped by commit and line.

To publish a beta in the upstream repository, add release notes under `docs/changes/vX.Y.Z-beta.N.md` and update the package and lockfile versions. Build the ZIP, inspect its contents and scan for sensitive data. Record the reviewed file names and contents independently of ZIP timestamps and entry order.

```sh
version="v$(node -p "require('./package.json').version")"
folder=$(mktemp -d)
unzip -q artifacts/egri-portable.zip -d "$folder"
(cd "$folder" && find . -type f -exec shasum -a 256 {} + | LC_ALL=C sort | shasum -a 256) > "docs/changes/$version.files.sha256"
```

Commit the digest with the release notes. Wait for checks on main and compare the printed digest before pushing the matching tag on that commit. A tag build must match the reviewed digest before uploading the artifact. Only the tag publication job has write access. It verifies the tag, main commit, package version, release notes and archive checksum before attaching the tested ZIP and checksum to the GitHub pre-release.

## Before publishing

Review the exact files to be published, Git identities, tags, history and generated bundles. Exclude state directories, local configuration, keys, snapshots, screenshots and operator-specific plugins. Use reserved domains and synthetic data in examples. Review every secret scanner hit, including false positives from pinned model checksums.

Keep third-party copyright and license notices intact. Egri uses [MITNC-1.1](../LICENSE).

## Maintaining one codebase

Develop application changes on `main`. Keep site-specific integrations, credentials and deployment settings outside the checkout. Exercise the shared interfaces with synthetic fixtures. Publish the same tested commit to each installation. When only a site adapter changes, deploy that module independently and leave the application commit unchanged.

For a local check, run `node --test tests/integration-plugins.test.ts tests/identity.test.ts`. See [site updates](integrations.md#updating-a-site) for private module locations and [managed releases](releases.md) for activation and rollback.
