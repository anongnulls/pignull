# Codemode on Cloudflare Workers

The [agent](agent/src/index.ts) stores a counter in a `Session` Durable Object.
It uses `RemoteCodemodeSandbox` to run a script in the separate
[sandbox Worker](sandbox/src/index.ts). The script can call `tools.count` while
the session retains the tool implementation and counter.

Read [the Workers guide](../../README.md#usage-on-cloudflare-workers) for
isolation details and execution limits.

## Try it locally

Run `just install` once from the repository root to build the local workspace
packages. With Wrangler available on your path, start both Workers locally.

```sh
cd packages/codemode/examples/cloudflare
WRANGLER_SEND_METRICS=false wrangler dev --local -c agent/wrangler.jsonc -c sandbox/wrangler.jsonc
```

In another terminal, POST a script to the agent. Each call adds two to the
counter while the session stays in memory.

```sh
curl -X POST http://localhost:8787 --data 'const n = await tools.count({ add: 2 }); text("n=" + n); return n'
```

## Optional deployment

The demo accepts scripts from any caller and shares one session across
requests. Add authentication, access controls and per-user sessions before
exposing it to others.

To deploy to a configured Cloudflare account, start with the sandbox. The
agent's `CODEMODE_SANDBOX` binding names that Worker in `script_name`. If you
rename the sandbox, update both configurations.

```sh
(cd sandbox && WRANGLER_SEND_METRICS=false wrangler deploy)
(cd agent && WRANGLER_SEND_METRICS=false wrangler deploy)
```
