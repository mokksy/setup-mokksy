# setup-mokksy

[![Test](https://github.com/mokksy/setup-mokksy/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/mokksy/setup-mokksy/actions/workflows/test.yml?query=branch%3Amain)

GitHub Action that downloads and caches the [Mokksy](https://mokksy.dev/) mock server, and can start it for the rest of
the job.

```yaml
- uses: mokksy/setup-mokksy@v1
  id: mokksy
  with:
    start-server: true
    stubs: ./mocks/stubs.yaml

- name: Run integration tests
  env:
    UPSTREAM_URL: http://127.0.0.1:${{ steps.mokksy.outputs.port }}
  run: ./run-integration-tests.sh
```

The port is also exported as `MOKKSY_PORT` to all later steps of the job, so the system under test can read it directly.

Without `start-server`, the action only installs the binary: `mokksy` is on `PATH` and `MOKKSY_BIN` points to it.

## Inputs

| Input             | Default               | Description                                                   |
|-------------------|-----------------------|---------------------------------------------------------------|
| `version`         | `latest`              | GitHub's latest Mokksy release, or a full version to pin it.   |
| `start-server`    | `false`               | Start the server for the rest of the job.                     |
| `port`            | `0`                   | Port to listen on. `0` picks a free one, without a race.      |
| `stubs`           |                       | YAML stub file to load, relative to the working directory.    |
| `startup-timeout` | `30`                  | Seconds to wait for `/__mokksy/health`.                       |
| `publish-logs`    | `on-failure`          | `always`, `never` or `on-failure`. See below.                 |
| `token`           | `${{ github.token }}` on GitHub.com | Token used to look up the latest release.       |

## Outputs

| Output | Description                                   |
|--------|-----------------------------------------------|
| `port` | Port the server listens on, set when started. |

## Behaviour

- Supported runners: Linux x64 and arm64, macOS arm64, Windows x64.
- The download is checked against the SHA-256 published with the release.
- The server listens on `127.0.0.1` and is stopped after the job.
- `publish-logs` decides when the server log is printed in the job log and uploaded as a `mokksy-log-*` artifact of the
  run. `on-failure` covers failed and cancelled jobs. The log shows the requests the server received, so use `never` if
  they hold data that must not be kept. The artifact is **not secret-masked**: a secret sent in a request body is
  stored in clear text, and on a public repository any signed-in user can download it.
- A failed upload is a warning and does not fail the job. GitHub Enterprise Server does not accept the upload, so the log
  is only printed there.
- Self-hosted runners that need a proxy should pin `version`: looking up `latest` ignores `HTTPS_PROXY`.
- The binary is kept in the runner's tool cache, which survives between jobs on self-hosted runners only.

## Development

`npm test`, then `npm run build` and commit `dist/`: the action runs from it.

Pull requests are tested on Linux. Windows and macOS are tested after a merge to `main`, on releases and on manual runs of
the `Test` workflow.
