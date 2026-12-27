# setup-mokksy action

- **ACT-1** MUST — Pick the release archive for linux x64/arm64, macOS arm64 and Windows x64; fail on any other platform.
- **ACT-2** MUST — Accept `latest` or a full semantic version, with or without a leading `v`.
- **ACT-3** MUST — Verify the archive against its published SHA-256 before extracting it.
- **ACT-4** MUST — Cache the binary in the tool cache, add it to `PATH` and set `MOKKSY_BIN`.
- **ACT-5** MUST — Start the server only when `start-server` is `true`.
- **ACT-6** MUST — Accept a port from `0` to `65535`, where `0` (default) lets the server pick a free one.
- **ACT-7** MUST — Publish the port the server reports as `MOKKSY_PORT` and as the output `port`.
- **ACT-8** MUST — Wait for `/__mokksy/health` on that port, and fail after `startup-timeout` seconds.
- **ACT-9** MUST — Stop the server after the job. Print its log and upload it as an artifact as `publish-logs` says: `always`, `never`, or `on-failure` (default).
- **ACT-10** MUST — Print the log with workflow commands disabled.
