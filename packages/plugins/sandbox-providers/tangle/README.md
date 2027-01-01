# `@paperclipai/plugin-tangle`

Tangle sandbox provider for Paperclip. [Tangle](https://tangle.tools) runs each
sandbox as a Linux workspace. The default `universal` image includes Node.js.
This package lives alongside E2B, Daytona and the other sandbox providers,
outside the root pnpm workspace. It uses the
[`@tangle-network/sandbox`](https://www.npmjs.com/package/@tangle-network/sandbox)
package. The package has not been published as part of this change; use a
local-path install for development. Its release manifest entry has
`publishFromCi: false` until a maintainer bootstraps the first npm publish.

## Build and install locally

Requires Node 24.11+, pnpm, and an installed Paperclip checkout.

```sh
cd packages/plugins/sandbox-providers/tangle
pnpm install --ignore-workspace --no-lockfile
pnpm typecheck
pnpm test
pnpm build
```

From the Paperclip checkout, with your instance running:

```sh
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin install /absolute/path/to/paperclip/packages/plugins/sandbox-providers/tangle
node cli/node_modules/tsx/dist/cli.mjs cli/src/index.ts plugin inspect paperclip.tangle-sandbox-provider
```

## Configure an environment

Configure Tangle under **Instance Settings -> Environments**, not from the
plugin page. Select the `tangle` provider.

- `apiKey`: a Tangle Sandbox API key. Create one at
  https://id.tangle.tools/app/keys. Paperclip saves a pasted key as a company
  secret. `TANGLE_API_KEY` on the Paperclip host is an optional fallback when
  the environment has no key.
- `reuseLease`: default `false`. With `false`, the plugin deletes the sandbox
  when the run ends. With `true`, the plugin stops the sandbox when the run
  ends, and the next run on the same issue resumes it. Disk stays. Compute is
  not billed while the sandbox is stopped. The provider lease ID is the
  sandbox ID, so it stays the same across resumes.
- `environment`: optional catalog environment, template, or image reference.
  A blank value uses the default `universal` image.
- `runtime`: optional `docker` or `firecracker`. A blank value uses the
  platform default. Firecracker images must be pinned by digest.
- `cpuCores`, `memoryMB`, `diskGB`: optional size. A blank value uses the
  account default.
- `egressMode`: optional `open`, `strict`, or `blocked`. `strict` requires
  `allowDomains`.
- `baseUrl`: optional Sandbox API URL. A blank value uses
  `https://sandbox.tangle.tools`.
- `namePrefix`: sandbox name prefix, `paperclip` by default.
- `timeoutMs`: default command timeout, 3600000 ms by default.

The default image includes Node.js, Python, pnpm and TypeScript. Confirm that
`tar` and each agent CLI the run needs are on the PATH, or set `environment`
to an image that provides them. See
[the sandbox runtime requirements](../SANDBOX-REQUIREMENTS.md).

The probe creates a sandbox, prepares the workspace and deletes the sandbox.
It uses real Tangle resources. The probe sandbox also has a 15-minute lifetime
and a 5-minute delete-after-stop timer.

## Implemented behavior

- Every sandbox is created with `agent: false`. Paperclip runs its own agent
  CLIs. The plugin does not start a Tangle coding agent, and the API key stays
  in the plugin worker.
- Sandboxes carry metadata `paperclip-provider=tangle`,
  `paperclip-environment=<id>` and `paperclip-run=<id>`.
- Commands run through `sh` in the workspace, with quoted arguments,
  per-command environment, staged stdin, and separate stdout and stderr.
  `box.exec()` accepts a timeout from 100 ms to 600000 ms. A longer command
  uses `box.process.spawn()`. A command timeout returns `timedOut: true`.
- Stdin is staged with the file API in a file only the sandbox user can read,
  and removed after the command. Writes larger than 5 MiB use
  `box.fs.uploadData()`.
- A failed acquisition deletes its sandbox. If Tangle cannot confirm the
  deletion, the plugin throws `PluginEnvironmentCreationCleanupError` with the
  sandbox ID, so the host records it and retries the teardown. The destroy hook
  checks that the sandbox metadata matches before it deletes it.
- A command on a stopped sandbox resumes the sandbox and runs the command one
  more time.
- Release deletes the sandbox and returns a receipt only after Tangle no longer
  lists it. With `reuseLease`, release stops the sandbox and keeps its disk.
- `onEnvironmentStopLease` stops the sandbox and keeps its disk.
  `onEnvironmentInspectLease` reads the sandbox state and does not change it.
- When the host requests a lease expiry, the plugin sets `maxLifetimeSeconds`
  to the remaining time. Tangle stops the sandbox at that time and keeps the
  disk. `deleteAfterStoppedSeconds` is 300, the documented minimum, so a
  stopped expired sandbox is deleted after five minutes.
- The plugin keeps one SDK client for each API key and base URL.

## Capability boundaries

Interactive login PTYs, template capture, native file sync, persistent
sessions, incremental output, duplex channels and runner ingress are not
advertised. Workspace transfer uses the host's base64-over-exec fallback.

## Gaps and TODOs

- TODO: The default `universal` image docs list Node.js, Python, pnpm and
  TypeScript. They do not list `tar` or the Paperclip agent CLIs. Confirm those
  binaries on a live sandbox, or require an image that includes them.
- TODO: The public limits page says `box.exec()` `timeoutMs` is 100 to 600000
  ms. The TypeScript types for `@tangle-network/sandbox@1.0.1140` say the run
  limit is 100 ms to one hour. This plugin follows the published limits page
  and uses `process.spawn()` above 600000 ms.
- TODO: The process spawn timeout ceiling is not listed on the limits page.
  The SDK example uses 3600000 ms. A Paperclip command longer than that value
  needs a documented spawn ceiling.
- TODO: Live smoke against `sandbox.tangle.tools` was not run in this change.
  Set `TANGLE_API_KEY` and `TANGLE_LIVE_TEST=1` to run `src/plugin.live.test.ts`.

## Opt-in live tests

Default tests use a mocked SDK and do not contact Tangle. To run against
Tangle, export `TANGLE_API_KEY`, then run:

```sh
TANGLE_LIVE_TEST=1 pnpm test
```

## Optional managed-image inclusion

The bundled catalog key is `tangle`. Include the `tangle` directory in the
Docker `CLOUD_BUNDLED_PLUGINS` build argument, then include `tangle` in the
managed configuration's `plugins.autoInstall` list. The catalog entry does not
auto-install the plugin or change the default image.
