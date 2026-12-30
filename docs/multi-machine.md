# Pair a device

Start the native workspace on the center with a dedicated loopback device port, for example `EGRI_DEVICE_PORT=43279 npm run egri`. The Mac must be able to reach the center through an existing trusted SSH login. Keep both listeners private.

Start the Mac workspace and register only the projects you want to use. In a separate terminal, use the same state directory. Substitute your own SSH destination and existing project paths.

```sh
npm run device -- projects
npm run device -- pair --host user@example.invalid --name Mac --project "$HOME/work/example"
```

Confirm the fingerprint and pairing code in the center’s device panel, then select the projects. Use one option per directory. `--project` shares session listings, `--view` also permits reading conversation content and `--execute` permits starting tasks. Keep the device client running. To reconnect run `npm run device -- connect`. Revoke the device at the center and use `npm run device -- forget` to remove local pairing.

For execution, set `EGRI_DEVICE_MODEL` in the Mac workspace process before starting it. The executing host supplies the model. Codex and OpenCode use a local gateway on the [configured port](configuration.md), and Claude Code uses its own provider. Confirm access and billing on the host first. The client does not grant blanket file access. When reconnecting, check the task receipt before sending another request.
