# MCP client conformance

Run the [MCP conformance suite](https://github.com/modelcontextprotocol/conformance) against the coding agent’s HTTP client from the repository root. This is a separate manual check. It requires a POSIX shell and a [source build](../../../../README.md). The runner uses `npx` to acquire and execute `@modelcontextprotocol/conformance@0.2.0-alpha.11`, which can require network access.

```bash
node packages/coding-agent/test/mcp-conformance/run.ts --help
node packages/coding-agent/test/mcp-conformance/run.ts
```

## How it works

The runner enumerates scenarios for `2025-03-26`, `2025-06-18`, `2025-11-25` and `2026-07-28`. The suite starts a scenario server and runs [the test client](client.ts) against it. The client uses the HTTP connection and OAuth sign-in code from the [MCP extension](../../docs/mcp.md). A simulated browser follows the authorization redirect to a loopback callback. Credentials stay in an in-memory store for the scenario.

The runner compares checks with [baseline.json](baseline.json). A missing or newly failed check, or a skipped baseline scenario within the requested set, can fail the run. The report also identifies checks that now pass. The extra `pi-client` check records whether the test client completed the scenario. Rejected sign-ins can produce a failed client check even when the protocol requires a refusal.

## Options

```bash
node packages/coding-agent/test/mcp-conformance/run.ts --mode 2025-11-25 --scenario auth/scope-step-up --verbose
node packages/coding-agent/test/mcp-conformance/run.ts --update-baseline
```

- Repeat `--mode` and `--scenario` to select protocol versions and scenarios.
- Use `--verbose` to print the suite’s output, including checks and the client log.
- Use `--keep-results` to retain `checks.json` and client output.
- `--update-baseline` replaces `baseline.json` with the results of a full run. Review the diff and investigate every new failure.

## Reading the baseline

The baseline records earlier observations. A passing comparison can still include known failures. Review the failing check IDs for each mode and the current output before drawing conclusions.

- `auth/basic-cimd` exercises a hosted Client ID Metadata Document. The agent has no hosted document. Use a pre-registered client ID or dynamic registration with a compatible server. See [MCP authentication](../../docs/mcp.md).
- `auth/scope-retry-limit` repeatedly rejects the requested scope. The client stops retrying.
- The baseline also records elicitation and request-metadata differences and some rejected OAuth scenarios. Inspect the protocol version and individual assertion results for each case.

Keep verbose output and retained results private. Use synthetic data for reproductions.
