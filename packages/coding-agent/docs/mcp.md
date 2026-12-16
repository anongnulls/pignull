# MCP Servers

Connect [Model Context Protocol](https://modelcontextprotocol.io) servers over stdio or streamable HTTP to give the model access to their tools and resources.

## Quick setup

Register a local stdio server with its executable already installed. Inspect the saved configuration, then explicitly check the server.

```bash
pignull mcp add filesystem -- mcp-server-filesystem .
pignull mcp list
pignull mcp list --check
```

For remote HTTP, supply the endpoint and a reference to an environment variable. Replace the example address with your service. Enable remote MCP tools for the invocation that needs them.

```bash
pignull mcp add docs --url https://example.com/mcp --bearer-token-env-var DOCS_TOKEN
PIGNULL_ALLOW_MCP_NETWORK=1 pignull
```

The commands save user-level servers by default. Add `--local` or `-l` for a project. Use `/mcp` to inspect definitions, sign in, reconnect, change exposure, or enable and disable servers. Run `/reload` after editing configuration outside the session.

### When a connection opens

Startup, session restoration, `/mcp` status and plain `mcp list` load configuration locally. The commands `mcp list --check`, `/mcp reconnect <server>` and login explicitly request connections. Checking a server can start its configured process and run commands that supply environment or header values.

Starting a task with MCP tools enabled permits discovery and tool calls for that task. Local programs can make their own network requests. Loopback HTTP servers can run during a task. Remote HTTP servers also require `PIGNULL_ALLOW_MCP_NETWORK=1`. Set `PIGNULL_OFFLINE=1` to prevent task discovery of HTTP servers. Use `--no-mcp` to disable the built-in integration or `--no-tools` to exclude all tools. Disable individual servers with `"enabled": false`. Transports close when the task settles. A later call can reconnect to a previously discovered server.

Tool summaries list HTTP hosts that returned headers separately from attempts without a reply. The observer covers Node HTTP and fetch in the calling process. Child programs, workers, other transports and requests made by the server can reach further destinations. Those destinations are unknown. Text print mode sends summaries to standard error. JSON, RPC and SDK consumers can inspect `toolNetwork` on `tool_execution_end` and `agent_settled`. This field contains `responded`, `attempted` and `unknown`. It omits URL paths, queries, request bodies and headers.

## Configure servers

The client reads user-level servers from `~/.pignull/agent/mcp.json` and project servers from `.pignull/mcp.json`. Project configuration is read only after [project trust](security.md#understand-project-trust) is granted. A project entry replaces a user-level entry with the same name.

A project entry without `command`, `url`, or `type` overrides only `enabled`, `exposure`, and `toolExposure` of the user-level server with the same name and keeps the rest, including `env`, `headers`, and `auth`. For example, this turns off a user-level server in one project:

```json
{
  "mcpServers": {
    "internal-tools": { "enabled": false }
  }
}
```

The format matches other MCP clients:

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "mcp-server-filesystem",
      "args": ["."]
    },
    "docs": {
      "url": "https://example.com/mcp",
      "headers": { "Authorization": "Bearer ${DOCS_TOKEN}" },
      "description": "Search and read the product documentation"
    }
  }
}
```

Use the local [MCP configuration schema](../schemas/mcp.schema.json) for editor validation. Unknown fields are ignored.

Stdio servers use `command`, `args`, `env`, and `cwd`. Relative `cwd` values resolve against the session directory. A leading `~/` in `command`, an argument, or `cwd` names the home directory.

HTTP servers use `url`, `headers`, `oauth` (see [Authenticate with OAuth](#authenticate-with-oauth)), and `auth` (see [Send a provider token instead of OAuth](#send-a-provider-token-instead-of-oauth)). The legacy SSE transport is not supported.

Both server types support:

- `timeout`: per-request timeout in seconds (default 60). Progress notifications reset it.
- `protocol`: `"2026-07-28"` to speak only the stateless MCP revision (see [Protocol versions](#protocol-versions)). Default: `"auto"`.
- `enabled: false`: keep the entry without connecting to it.
- `exposure` and `toolExposure`: control how tools reach the model (see [Control tool exposure](#control-tool-exposure)).
- `description`: what the server offers, in a sentence. It lists the server in the system prompt (see [Control tool exposure](#control-tool-exposure)), tool search ranks the server's tools by it, and codemode's `describeNamespace()` returns it. Without it, the first line of the server instructions is used once the server connects.

Keep personal servers and servers with credentials in the user-level file. Use the project file only for servers the project requires, and only in trusted projects.

### Configuration rules

- Server names may contain only letters, digits, `_`, and `-`. Tools are named `mcp__<server>__<tool>`, with every character other than letters, digits, and `_` replaced by `_`; tools of a server whose names then collide all get a hash suffix. Server names that differ only in `-` and `_` count as the same server: a second one is rejected, and a `mcp.json` server overrides a registered one.
- `type` is optional. A `command` selects stdio and a `url` selects streamable HTTP. When present, `type` must be `stdio`, `http`, or `streamable-http`.
- `sse` is rejected. Servers that document an SSE endpoint often also provide streamable HTTP, commonly at `/mcp` instead of `/sse`.
- `command` is one executable and `args` contains its arguments. It is not a shell command string.
- `env` and `headers` values can use environment variables such as `${GITHUB_TOKEN}`. They can also run a command with `!command`, but the command must make up the whole value, for example `"Authorization": "!echo Bearer $(gh auth token)"`.
- Invalid entries are reported and skipped without preventing other servers from connecting.

`pignull mcp add` and `pignull mcp remove` cover common changes from a shell. See [MCP commands](cli.md#mcp-commands) for their options.

### Inspect or change a server

`/mcp` lists configured servers with their state, tool count, exposure, and configuration source. Servers that need attention appear first. Select a server to inspect its tools and connection details, reconnect, sign in or out, change exposure, or enable and disable it.

Exposure and enabled-state changes are saved to the file that defines the server without replacing unrelated content. In a trusted project, "Enable in this project" and "Disable in this project" add a project override for a user-level server; later changes to that server are saved to the override. Disabled servers remain listed. Outside the interactive TUI, `/mcp` prints server status; `/mcp login <server>`, `/mcp logout <server>`, and `/mcp reconnect <server>` perform those actions directly.

Shell commands work without a session: `pignull mcp add`, `pignull mcp remove`, `pignull mcp list`, `pignull mcp login`, and `pignull mcp logout`. Shell commands do not load extensions.

### Diagnose connection problems

Run `pignull mcp list --check` to connect to every enabled server and print its state, tools, and errors. It exits with status 1 when an entry is invalid or an enabled server is not connected. `/mcp` shows the full connection error and the tail of stderr from a failed stdio server.

Configuration errors appear on load. Failed connections and required sign-ins appear after a connection attempt. Server logging notifications are appended to `~/.pignull/agent/mcp.log` as `<time> [<server>] <level> <logger>: <message>`. The file moves to `mcp.log.1` after it grows past 5 MB.

The first task starts discovery for eligible servers. A server's tools appear once it connects; the `codemode` tool's description does not change when servers connect. The first prompt waits up to 10 seconds only for servers with `direct` tools, which must be declared in its request. Other servers are waited for when they are needed: a codemode script waits for the servers it names (`mcp__<server>`) and, when it calls `api()` or `searchTools()` or reads `ALL_TOOLS`, for all of them; `tool_search` and the resource tools also wait for all of them. HTTP network errors and transient statuses (408, 429, and 5xx) are retried twice. A dropped connection is shown as disconnected and reconnects on the next call. When a server announces a changed tool list, new tools are added and withdrawn tools become unreachable.

Stopping a stdio server closes its stdin, sends SIGTERM, then sends SIGKILL to its process group. This also stops servers launched through wrappers such as `npx` or `uvx`.

### Protocol versions

MCP `2026-07-28` is a stateless revision without the `initialize` handshake of earlier revisions. The client starts every connection with `initialize`, as servers of earlier revisions expect, so they work as before. Servers that speak both revisions answer it and use the earlier one: older servers break on any request they do not know (Python servers before mcp 1.9.4 stop answering), so the client does not ask them whether they speak `2026-07-28` too.

A server that rejects `initialize` is asked with `server/discover` and spoken to with `2026-07-28`. A stdio server that exits after rejecting `initialize`, or refuses `server/discover` on that process, is started once more with `2026-07-28`.

Set `"protocol": "2026-07-28"` to use the stateless revision with a server that speaks both.

With `2026-07-28` servers, the client answers their requests for the workspace roots, and fails tool calls that ask for other input (elicitation or sampling), which the client does not support. The client follows their tool list changes on a `subscriptions/listen` stream, which it reopens when it ends.

## Migrate configuration from another client

Move the converted entry under `mcpServers` in `mcp.json`, then run `pignull mcp list` to validate it.

| Client | Conversion |
|---|---|
| Claude Desktop, Claude Code, or Cursor | Copy the existing `mcpServers` entry. |
| VS Code | Move an entry from the top-level `servers` object and replace `${input:...}` prompts with `${NAME}` environment variables. |
| Codex | Convert `[mcp_servers.<name>]` TOML fields such as `command`, `args`, `env`, and `url` to JSON. |
| OpenCode | Convert `"type": "local"` to a stdio entry, split its `command` array into `command` and `args`, rename `environment` to `env`, and replace `{env:NAME}` with `${NAME}`. Convert `"type": "remote"` to a URL entry. |

## Authenticate with OAuth

Remote servers using OAuth and dynamic registration need no credentials in `mcp.json`:

```json
{
  "mcpServers": {
    "issues": { "url": "https://example.com/mcp" }
  }
}
```

When the server rejects an unauthenticated connection, `/mcp` shows that it needs sign-in. Select "Sign in", run `/mcp login issues`, or run `pignull mcp login issues`. The client opens the authorization page and waits for approval. If the browser runs on another machine, such as over SSH, paste its redirected URL into the sign-in screen. A running session uses the new credentials on its next turn.

The client uses a configured OAuth registration or registers dynamically. It stores tokens in `~/.pignull/agent/mcp-auth.json`, and refreshes access tokens when they expire or the server rejects them. If a server later requests additional scope, the client asks for sign-in again. Signing out deletes the stored credentials.

Credentials belong to a server name and URL. Servers with the same URL under different names, such as one per account, sign in separately; servers with the same name and URL in different `mcp.json` files share one sign-in.

OAuth applies to HTTP servers that configure neither an `Authorization` header nor `auth`. For a server that does not support dynamic client registration, configure a registered client:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": { "clientId": "my-client", "clientSecret": "${EXAMPLE_SECRET}", "callbackPort": 8765 }
    }
  }
}
```

The redirect URI must match the registered URI. `callbackPort` uses `http://127.0.0.1:<port>/callback`. To use another URI, set `callbackUrl`; it must use HTTP on `localhost`, `127.0.0.1`, or `[::1]`. The client sends it exactly as written. When `callbackUrl` omits a port, the client uses `callbackPort` or a free port and adds it to the URI, as allowed for loopback redirects by RFC 8252. `clientSecret` is optional and can use an environment variable or command.

Set `scope` to a space-separated list for servers that do not advertise their required scopes. Otherwise, the client requests the advertised scopes. Later scope requests are added to the configured value.

Dynamic registration uses the executable name by default. An application can provide its own `clientName` for registration. Sign out before changing it. The `clientRegistration` modes `auto` and `dcr` support dynamic registration. This application does not host a Client ID Metadata Document. Servers requiring one need a separate approved registration. The CLI accepts `--oauth-client-registration auto` or `--oauth-client-registration dcr`.

The client finds the authorization server through the server's protected resource metadata (RFC 9728) and checks that the authorization server's metadata names the expected issuer (RFC 8414). Some servers advertise the wrong authorization server or none, so sign-in opens a page that does not exist. Set `authServerMetadataUrl` to the metadata document of the right authorization server:

```json
{
  "mcpServers": {
    "example": {
      "url": "https://mcp.example.com/mcp",
      "oauth": { "authServerMetadataUrl": "https://example.okta.com/.well-known/openid-configuration" }
    }
  }
}
```

The client uses that document instead of discovery and trusts it as configured, so only point it at a document you trust. OAuth discovery, registration and token requests require public HTTPS destinations and reject redirects. A local MCP server configured on `localhost`, `127.0.0.1` or `[::1]` can serve its own OAuth requests on the same origin, including over HTTP. This restriction does not affect loopback callbacks.

`authServerMetadataUrl` overrides only issuer discovery. If the protected-resource discovery URL redirects, verify the final document URL independently and set `oauth.protectedResourceMetadataUrl` to that exact HTTPS URL. The client then fetches the document directly, even when the server advertises a different URL in its challenge. An explicitly selected document must load without redirects and identify the configured MCP resource. The client uses its scopes and resource identifier during sign-in.

The client records the issuer and token endpoint when it prepares browser sign-in. Code exchange and refresh use the recorded destination, including when a metadata document changes. Changing either metadata URL setting requires a new sign-in, as do older grants without a saved destination. A pending sign-in and an existing grant retain separate destinations and client registrations until the new sign-in succeeds.

New credentials use versioned keys in `mcp-auth.json`. On upgrade the client keeps only the old access token and its scope and expiry. It can use that token for the rest of its lifetime only when neither metadata URL override is configured. It never refreshes an imported token. Sign in again if you use an override, the token expires or the server rejects it. Older clients that support named accounts see an empty entry at the old name key. They need a separate sign-in. Cancelling browser approval on the older client leaves the active grant available to the newer one. Completing sign-in on the older named client replaces that grant. Signing out on the older named client prevents that grant from resuming. Loading or removing a different name at the same URL leaves existing named accounts alone.

Sign-out removes credentials and leaves a versioned sign-out record for that name. Repeating sign-out in an older client can delete the old name entry, but the newer client still keeps that name signed out. If the older client then moves or writes tokens without the name marker, the newer client cannot tell whether you signed in or inherited another account. Sign in again with the newer client in that case.

Clients that predate named accounts cannot change or sign out a named grant. They use a separate URL-only account, which the first unclaimed name to load it takes over. Before switching to a URL-only client, sign out each named account you want to retire using a client that supports names. Sign out the URL-only account before switching back if you do not want another name to take it over.

The client verifies a private `mcp-auth.json.recovery` copy, writes and verifies `mcp-auth.json.pending`, then atomically replaces the live file. A digest in `mcp-auth.json.recovery.sha256` identifies the intended replacement. If a write stops before the recovery copy is published, the next successful store access removes any leftover pending file and digest without checking the digest against the live file. Cleanup at that stage does not prove a match. Once the recovery copy exists, cleanup requires the live file to match that copy or the digest of the intended replacement. Treat all these files as credentials.

**Before downgrading**, stop other clients and use the newer client to access a configured OAuth server. Confirm the recovery, digest and pending files are gone before letting an older client write. Older clients do not check the recovery files. If verification fails or an older client has already changed the live file, stop all clients and preserve the live file and recovery files privately. Do not restore an older copy over the live file. That can undo a sign-out or discard a new sign-in. If the last account changes cannot be confirmed, move the files together to a private location and sign in again with a fresh store.

Dynamic registration uses the issuer origin. If your provider hosts registration separately, verify its exact endpoint before setting `oauth.approvedRegistrationEndpoint` to that public HTTPS URL. The advertised URL must match the configured exception exactly, including path and query.

### Send a provider token instead of OAuth

For a server that accepts the credential of a [provider](providers.md) — one you sign into with `/login` or configure a key for — set `auth` instead of configuring OAuth:

```json
{
  "mcpServers": {
    "internal": { "url": "https://mcp.example.com/mcp", "auth": { "provider": "mycompany" } }
  }
}
```

The client sends the provider's current credential as a bearer `Authorization` header and looks it up again for each MCP call, so refreshed credentials apply without reconnecting. When the server answers 401, the client reports that it needs `/login <provider>`. The credential goes to `url`: `auth` is therefore allowed only in the user-level `mcp.json`, so a project configuration cannot direct a stored credential to a URL it chooses, and `url` must use HTTPS, except on `localhost`, `127.0.0.1`, or `[::1]`.

## Control tool exposure

Each server tool is registered as `mcp__<server>__<tool>`. The server's `exposure` determines how the model reaches it:

| Exposure | Behavior | Typical use |
|---|---|---|
| `codemode` (default) | Callable from [`codemode`](cli.md#tools) scripts, but not declared to the model. Scripts find tools with `api()`. | General MCP servers, especially when scripts should combine or filter calls. |
| `deferred` | Not declared until [`tool_search`](cli.md#tools) loads a match for the next model call. | Large servers whose tools should be called directly after discovery. |
| `direct` | Declared to the model like a built-in tool and also callable from codemode. | Small, frequently used tool sets. |
| `hidden` | Registered but unreachable. | Servers or tools that should remain unavailable. |

`codemode-deferred` is accepted as an alias for `codemode`.

Servers with `codemode` or `deferred` tools are listed in the `mcp_servers` section of the system prompt, with how their tools are reached and one line from the configured `description` or, once connected, from the server instructions. The client updates the section when a prompt starts, after waiting for servers with `direct` tools. When it changed, for example because a server connected and its summary became available, the client appends the new section to the conversation instead of changing tool declarations, so earlier messages stay cached. While `codemode` is active, a connected server is listed in the `codemode` section instead, as a namespace with the same summary (see [Find tools](codemode.md#find-tools)). `api()`, `describeNamespace()`, and the `namespace` option of `searchTools()` accept `mcp__dev-tools`, `mcp__dev_tools`, `dev-tools`, or `dev_tools`.

The client activates `codemode` when a server with `codemode` exposure connects. It activates `tool_search` for a server with `deferred` exposure. To make the model see a tool without searching, give it `direct` exposure with `toolExposure`. A `direct` tool with a parameter name some providers reject (anything outside letters, digits, `_`, `.`, and `-`, such as `$vectorSearch`) is reached from codemode instead, since declaring it would fail every request; the client says so with the other problems that need attention.

`toolExposure` overrides the server exposure for individual tools. Keys are exact server tool names or patterns where `*` matches any characters. Exact names win over patterns; among patterns, the first match wins. A server with `hidden` exposure can expose only selected tools:

```json
{
  "mcpServers": {
    "github": {
      "url": "https://api.githubcopilot.com/mcp/",
      "exposure": "deferred",
      "toolExposure": {
        "search_code": "direct",
        "get_*": "codemode",
        "delete_*": "hidden"
      }
    }
  }
}
```

`pignull mcp list --check` marks tools whose exposure differs from their server. The Tools view in `/mcp` also shows the effective exposure.

Tools with `codemode` or `deferred` exposure can be reached through either indirect mechanism: codemode scripts can call them, and `tool_search` can load them. Codemode calls do not depend on the active tool set, so they remain available after `/tree`, resume, and fork. Tools loaded by `tool_search` are recorded in the transcript and remain declared on that branch.

`--tools` does not remove MCP tools unless one of its entries starts with `mcp__`; `pignull --tools read,codemode,'mcp__docs__*'` keeps only the tools of `docs`. `--exclude-tools` accepts the same patterns, and `--no-mcp` disables MCP for one run (see [Tools](cli.md#mcp-tools)).

To keep `codemode` active without MCP servers, add `"defaultTools": ["+codemode"]` to [settings](settings.md#tools). To prevent automatic codemode activation, set `"autoEnableCodemode": false` beside `mcpServers`. A project value overrides the user-level value. The client warns once when neither `codemode` nor `tool_search` is active and non-direct tools cannot be called.

Text results over 20 KB reach the model with their middle removed around a `…N chars truncated…` marker. The full text is saved to a temporary file named in the result. Codemode scripts receive the complete result and can reduce it before returning output to the model.

Codemode scripts receive the complete MCP `CallToolResult`, including `content`, `structuredContent`, and `isError`. A result with `isError` resolves inside scripts but is reported as an error for direct calls. `image(result.content[0])` forwards an image block. Server instructions are not part of any tool description; `api("<server>")` shows them with the server's tools when they are short, and `describeNamespace("mcp__<server>")` returns them whole with the server's tool names.

## Use resources

When a connected server offers [resources](https://modelcontextprotocol.io/specification/2025-11-25/server/resources), the client adds the resource tools used by Codex and OpenCode:

- `list_mcp_resources` lists resources as JSON: `{ server?, resources: [{ server, uri, name, ... }], nextCursor? }`. With `server`, it lists one page; `cursor` continues with the next page. Without `server`, it lists every resource from every server.
- `list_mcp_resource_templates` lists URI templates for resources the servers do not list directly.
- `read_mcp_resource` reads a resource by `server` and `uri`. Text reaches the model as text and images as images. Other binary resources are saved to temporary files, and the model receives the path. Scripts receive `{ server, uri, contents }`.

These tools reach every enabled, non-hidden server with resources. Their exposure is the widest exposure among those servers: `direct`, then `codemode` or `deferred`. Resource links in tool results identify `read_mcp_resource` and the server.

Resources for MCP Apps, identified by `ui://` URIs or `text/html;profile=mcp-app`, are omitted because the client does not render them. Resource icons are also omitted.

Reading and listing resources is retried once after a transient HTTP error (408, 429, or 5xx). Tool calls are not retried because the server may already have performed them.

## Permissions

Every MCP call passes through the tool pipeline. Extension `tool_call` and `tool_result` handlers, including permission gates, therefore apply to MCP tools. Calls made from codemode scripts carry the codemode call ID as `parentToolCallId`.

`api.getAllTools()` reports the annotations declared by each server: `readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`. Permission extensions can use these hints to decide which calls require confirmation (see [Tool exposure](extensions.md#tool-exposure)). Resource tools are marked read-only.

## Extensions and SDK

### Add servers from extensions

Extensions can add servers for the current session with `api.registerMcpServer(name, config)`, using the same shape as an `mcpServers` entry (see [MCP servers in extensions](extensions.md#mcp-servers)). Registered servers connect like configured servers and appear in `/mcp` with the extension as their source.

Changes to enabled state or exposure apply only to the current session. A file-configured server with the same name takes precedence, and `/mcp` lists the overridden registration. `pignull mcp` shell commands do not load extensions and only see file-configured servers.

### Replace the built-in MCP support

An installed extension that registers `/mcp` replaces the built-in MCP support for sessions. The client then does not read `mcp.json` or connect its servers in a session, and `/mcp` belongs to the extension. Remove the extension to restore the built-in behavior. To disable built-in MCP support without a replacement, disable `mcp` under Built-in in `pignull config`, or set `"extensions": ["-builtin:mcp"]` in [settings](settings.md#resources). `--no-mcp` disables it for one run.

An extension that registers `codemode` or `tool_search` similarly replaces the built-in tool with that name. The client activates the replacement for MCP servers and waits for the servers its calls need only when it declares [`reachesTools`](extensions.md#tool-exposure). Shell-level `pignull mcp` commands always use the built-in implementation.

### Use MCP from the SDK

SDK sessions do not load built-in extensions. Add the MCP extension, the codemode extension for `codemode` servers, and the tool-search extension for `deferred` servers to the resource loader. See [Codemode and MCP](sdk.md#codemode-mcp).
