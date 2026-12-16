# pignull MCP client

This standalone Model Context Protocol client implements the wire protocol directly.

The package provides a transport-neutral client core, stdio and Streamable HTTP transports, a stdio transport over a pipe to a program started elsewhere, and an in-memory testing transport.

## Usage

Run `just install` from the repository root to install dependencies, build the workspace and link the CLI. The examples use imports relative to that root. After editing a package, run `just build` to refresh its output.

This example runs the [local echo server](test/fixtures/stdio-server.mjs) that the stdio tests use. To connect your own server, replace the command and arguments with a trusted executable and use the tool names it advertises.

```typescript
import { McpClient, StdioTransport } from "./packages/mcp/dist/index.js";

const transport = new StdioTransport({
	command: process.execPath,
	args: ["./packages/mcp/test/fixtures/stdio-server.mjs"],
});
const client = new McpClient({ name: "my-client", version: "1.0.0" });
try {
	await client.connect(transport);
	console.log(await client.listTools());
	const result = await client.callTool("echo", { text: "hello" });
	console.log(result.content);
} finally {
	await client.close();
}
```

For a remote server, use `new StreamableHttpTransport({ url, headers })`. Fetch can be injected for proxying or custom networking.

An MCP transport owns framing and I/O. It delivers individual JSON-RPC messages to `McpClient`; the client owns request correlation, initialization, timeouts, cancellation, server requests, and protocol-level helpers.

### Protocol versions

MCP `2026-07-28` is a stateless revision: there is no `initialize` handshake and no session, and every request carries the protocol version and the client's info and capabilities in `_meta`. Earlier revisions start with `initialize`.

`McpClient` sends `initialize` first, so servers of every earlier revision see what they always saw. Servers that speak both revisions answer it and stay on the earlier one. Only when a server rejects `initialize` (with a JSON-RPC error, or over HTTP with status 400) does the client send `server/discover` and, when the server lists `2026-07-28`, speak that. When `server/discover` fails as well, `connect()` fails with an `McpInitializeRejectedError` (`rejection`, `discoverError`). Some stdio servers that only speak `2026-07-28` exit after rejecting `initialize`, or refuse `server/discover` on that process; a new process connected with `protocol: "2026-07-28"` works with them. `protocol: "2026-07-28"` skips `initialize` and speaks only the stateless revision, also to servers that speak both.

On the stateless revision, the client:

- answers results that ask for input (`resultType: "input_required"`) with the handler of the input request's method (`roots/list` from `roots`, or one registered with `setRequestHandler`), and sends the request again with the answers. Input it has no handler for fails the request.
- over HTTP (transports with `sendsHeaders`), sends `Mcp-Method`, `Mcp-Name`, and the `Mcp-Param-*` headers that tools' `x-mcp-header` annotations ask for, leaves out tools whose annotations are invalid (reported through `onError`), and lists the tools again once when the server reports mismatching headers.
- asks for log messages at `logLevel` with every request, when that option is set.
- pings with `server/discover`, as the revision has no `ping`.

#### Extensions

MCP extensions (such as `io.modelcontextprotocol/files` for file uploads) are declared in `capabilities.extensions`, which goes with every request; `serverCapabilities.extensions` holds what the server supports. Results of the extensions' own result types fail the request unless the request names `onExtensionResult`. Its handler receives the whole result, does what the extension asks for, and returns the `requestState` to continue with; the client sends the same request again (same params and headers, new id) with that `requestState`. If the handler throws, or a later attempt fails, nothing is sent again.

```typescript
const client = new McpClient({
	name: "my-app",
	version: "1.0.0",
	capabilities: { extensions: { "io.modelcontextprotocol/files": { upload: {} } } },
});
await client.connect(transport);
const result = await client.callTool("save_to_folder", args, {
	onExtensionResult: async ({ resultType, uploads, requestState }, { signal }) => {
		if (resultType !== "upload_required" || typeof requestState !== "string") throw new Error("Unexpected result");
		await uploadFiles(uploads, signal); // the host checks the targets and sends the bytes
		return { requestState };
	},
});
```

`listen(filter)` opens a `subscriptions/listen` stream, which such servers need to send notifications such as `notifications/tools/list_changed` to `onNotification` listeners. It resolves once the server acknowledged the stream, with the notification types it agreed to; `closed` settles when the stream ends and `close()` ends it.

### Stdio servers started elsewhere

`PipeTransport` speaks MCP's stdio framing over a program that something else starts, for example on another machine. `open` starts the program, connects its stdout and stderr to the given handlers, and returns an `McpPipe` (`write`, `closeStdin`, `close` to kill, and an `exited` promise). Supply a host function that implements the `open` contract.

```typescript
import { PipeTransport, type PipeTransportOptions } from "./packages/mcp/dist/index.js";

function transportFor(open: PipeTransportOptions["open"]) {
	return new PipeTransport({ open });
}
```

Closing the transport closes the program's stdin and kills it if it has not exited after `closeTimeoutMs` (default 2000). The transport closes when the program ends.

### Tools for an LLM

`toLlmContent(result)` converts a `CallToolResult` to text and image content for a model, using the [model library](../ai/README.md) types `TextContent` and `ImageContent`. Text and images pass through, embedded text and image resources are unwrapped, and audio, resource links, and binary resources become short text placeholders. A result without content blocks but with `structuredContent` becomes its JSON.

Wrap each MCP tool in an `AgentTool` for the [agent library](../agent/README.md).

```typescript
import type { AgentTool } from "./packages/agent/dist/index.js";
import { toLlmContent } from "./packages/mcp/dist/index.js";

const tools: AgentTool[] = (await client.listTools()).map((tool) => ({
	// Providers allow at most 64 characters of [A-Za-z0-9_-].
	name: `mcp_${tool.name}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64),
	label: tool.title ?? tool.name,
	description: tool.description ?? tool.name,
	// Providers require an object schema, and some reject one without `properties`.
	parameters: { ...tool.inputSchema, type: "object", properties: tool.inputSchema.properties ?? {} },
	execute: async (_toolCallId, params, signal) => {
		const result = await client.callTool(tool.name, params as Record<string, unknown>, { signal });
		// MCP reports tool failures in the result instead of as a protocol error.
		return { content: toLlmContent(result), details: undefined, isError: result.isError === true };
	},
}));
```

`createMcpToolName(server, tool, isTaken)` builds `mcp__<server>__<tool>`, limited to the characters and the 64-character length providers accept, with a hash suffix for long names and for names `isTaken` reports as used by another tool. `mcpNamespace(server)` is the prefix of a server's tool names. `normalizeMcpInputSchema()` turns an input schema into an object schema with `properties`, and `limitMcpContent(content, saveOutput)` keeps model-facing text within `MCP_OUTPUT_MAX_BYTES` (20KB) by cutting its middle; `saveOutput`, when given, stores the full text and returns the path the model can read it from. `toMcpModelContent(server, result, { saveOutput, readResourceTool })` converts text blobs into text, saves binary resources through `saveOutput` and names `readResourceTool` in resource links. `createMcpResultSchema(tool.outputSchema)` is the output schema for programs (such as code mode scripts) that get a tool's whole `CallToolResult`, with the tool's own output schema as `structuredContent`.

The [mcp-codemode example](../agent/examples/mcp-codemode) also forwards progress, passes `structuredContent` through, and lets [code mode](../codemode/README.md) scripts call the tools.

### OAuth

The OAuth client is optional. This example contacts the server you select and opens a local callback listener. Use a server you trust.

```typescript
import { McpClient, StreamableHttpTransport } from "./packages/mcp/dist/index.js";
import {
	adaptOAuthProvider,
	authorizeMcp,
	McpOAuthAuthorizationRequiredError,
	McpOAuthProvider,
	OAuthCallbackServer,
} from "./packages/mcp/dist/oauth/index.js";

const serverUrl = "https://mcp.example/mcp";
const callback = await OAuthCallbackServer.listen();
let authorizationUrl: URL | undefined;
const oauth = new McpOAuthProvider({
	serverUrl,
	redirectUrl: callback.redirectUrl,
	clientMetadata: { client_name: "My MCP client" },
	onRedirect: (url) => {
		authorizationUrl = url;
	},
});

const connect = () => {
	const client = new McpClient({ name: "my-client", version: "1.0.0" });
	return {
		client,
		connected: client.connect(
			new StreamableHttpTransport({ url: serverUrl, authProvider: adaptOAuthProvider(oauth) }),
		),
	};
};

const first = connect();
try {
	await first.connected;
} catch (error) {
	if (!(error instanceof McpOAuthAuthorizationRequiredError)) throw error;
	const state = await oauth.state();
	const result = callback.waitForCallback(state);
	// Open authorizationUrl in the user's browser here.
	const { code } = await result;
	await authorizeMcp(oauth, { serverUrl, authorizationCode: code });
}

const { client, connected } = connect();
await connected;
```

Inject `McpOAuthStateStore` into `McpOAuthProvider` for durable credentials. The package does not open a browser or choose where credentials are stored. Use a new storage key for bound credentials, separate from any key used by older SDK versions. Require a fresh sign-in when upgrading. Keep the keys separate during rollback because older versions cannot enforce issuer and token endpoint bindings.

To import a refreshable grant, pass its verified discovery record to `McpOAuthProvider.saveTokens(tokens, discovery)`. Without that record the provider discards the refresh token. The access token can finish its lifetime under default metadata settings. Neither cached discovery nor the MCP resource URL establishes the issuer of an imported grant.

`createMcpAuthProvider` checks both configured metadata URLs on each access-token read. If your `settings()` resolves secrets, supply a separate `metadataSettings()` returning only `authServerMetadataUrl` and `protectedResourceMetadataUrl` so credential resolution runs only for refresh.

For a custom `OAuthClientProvider`, implement `credentialSnapshot()` to read the canonical server URL and its complete state atomically. When called with `credentialSnapshot(true)`, assign a generation to any older bound refresh grant under the store lock. A retry without a generation cannot resume browser sign-in. Save the PKCE verifier, state, `pendingDiscovery` and the dynamic registration used by the browser request together in `saveCodeVerifier()`, even when reusing the active registration. This keeps the pending code exchange independent of a rejected refresh. Before creating state and again before saving the verifier, check the expected grant and pending authorization under the store lock. A sign-out must cancel the fallback. Keep the active client and grant available for refresh. On successful exchange, `saveTokens()` must check the verifier and commit the pending registration, tokens and `tokenDiscovery` together. The flow checks persistence before browser handoff. Using `McpOAuthProvider` with a state store implements these steps for you.

Each `McpOAuthProvider` has its own write queue. If instances or processes share a credential record, implement `McpOAuthStateStore.update()` as a single atomic read, mutation and write under a shared lock, or serialize all access across those instances. The refresh lock alone does not cover browser sign-in. Return the latest record to the mutation and skip the write when it returns `undefined`. Custom providers must generate a new `grantId` for each committed token set and check the initiating snapshot in the same transaction before applying a refresh response or invalidating rejected credentials.

Pass the same `authorizationServerMetadataUrl` and `protectedResourceMetadataUrl` overrides to `adaptOAuthProvider(oauth, policy)` and `authorizeMcp(oauth, { ...policy, serverUrl, authorizationCode: code })`. The adapter rejects conflicting metadata settings before starting another authorization.

When registration is hosted on another public origin, verify the exact HTTPS URL before passing it as `approvedRegistrationEndpoint` to `McpOAuthProvider` or to `adaptOAuthProvider(oauth, { approvedRegistrationEndpoint })`. An explicit adapter setting takes precedence. The advertised endpoint must match the approval.

#### Sign-in in two halves

Use `startMcpSignIn()` and `completeMcpSignIn()` to handle the two halves of sign-in in separate requests. Both calls share an `McpOAuthServerStore`, a state store with a refresh lock. The caller chooses a loopback redirect URI or an HTTPS callback route it controls. `startMcpSignIn()` first tries to refresh the stored tokens under the store's refresh lock, so never call it while holding that lock; its `redirect` result is plain data the application can persist until the response arrives. Pass `completeMcpSignIn()` the same options, including the redirect URI you chose (not `started.redirectUrl`, which may be a variant specific to the MCP server).

```typescript
import { completeMcpSignIn, responseFromRedirectUrl, startMcpSignIn } from "./packages/mcp/dist/oauth/index.js";

const signIn = { serverUrl, store, settings: {}, redirectUrl: "https://app.example/mcp/callback", clientName: "My app" };
const started = await startMcpSignIn(signIn);
if (started.kind === "redirect") {
	// Send the browser to started.authorizationUrl; keep `started` until the response arrives.
	// Later, a callback route builds { code, state, iss } from its query; a pasted URL goes through:
	const response = responseFromRedirectUrl(pastedUrl, started);
	await completeMcpSignIn({ ...signIn, authorization: started, response });
}
```

For a browser on the same machine, `listenForLoopbackSignIn()` starts a loopback callback server and returns its redirect URI, and `waitForLoopbackSignIn()` waits for the response on it or for a pasted redirect URL. `clientMetadataDocuments` lets authorization servers that support Client ID Metadata Documents identify the application by a document it publishes instead of registering a client. `createMcpAuthProvider()` is the matching `AuthProvider` for connections: it refreshes the stored tokens and throws `McpOAuthAuthorizationRequiredError` when the user has to sign in.

The OAuth implementation is adapted from the MIT-licensed Model Context Protocol TypeScript SDK v1.29.0. Its license is included under `THIRD_PARTY_NOTICES/`.

### Configuration

`validateMcpServerConfig(name, entry, options)` validates one entry of the `mcpServers` shape that MCP clients share: stdio servers (`command`, `args`, `env`, `cwd`), Streamable HTTP servers (`url`, `headers`, `oauth`), and `enabled`, `description`, `timeout`, and `protocol`. It returns `{ kind: "stdio" | "http", config }` or `{ kind: "invalid", error }`. Fields it does not know stay in `config`, typed `unknown`, for the application to check afterwards, depending on `kind` where it matters. Resolving `${VAR}` references and relative paths is left to the application. `oauth.clientRegistration: "cimd"` is accepted only with `options.checkMetadataDocumentCallback`, which checks that the application's Client ID Metadata Documents list the callback.

```typescript
import { validateMcpServerConfig } from "./packages/mcp/dist/index.js";

for (const [name, entry] of Object.entries(file.mcpServers)) {
	const result = validateMcpServerConfig(name, entry);
	if (result.kind === "invalid") errors.push(result.error);
	else if (result.config.shared !== undefined && typeof result.config.shared !== "boolean") {
		errors.push(`server "${name}": shared must be a boolean`);
	} else servers.set(name, result);
}
```

`isMcpServerOverride(entry)` is true for entries without `command`, `url`, or `type`, which applications treat as overriding a few fields of a server defined in another file.

`./packages/mcp/dist/config-schema.js` has the same shape as a JSON Schema, built with [schema builders](../schema/README.md); the config types above are derived from it. `McpStdioServerSchema` and `McpHttpServerSchema` are closed entry schemas, for example for an editor schema of a config file. An application that adds fields of its own builds its entries from the property maps (`mcpStdioServerProperties`, `mcpHttpServerProperties`, `mcpServerBaseProperties`, `mcpOAuthProperties`) with the same schema builders. It does not express the cross-field rules (transport selection, port agreement, `cimd`): `validateMcpServerConfig` stays the check for loaded files.

```typescript
import { mcpServerBaseProperties, mcpStdioServerProperties } from "./packages/mcp/dist/config-schema.js";
import { bool, obj, opt } from "./packages/schema/dist/index.js";

const StdioEntrySchema = obj({ ...mcpStdioServerProperties, ...mcpServerBaseProperties, shared: opt(bool()) });
```

## Supported protocol surface

- MCP protocol version `2025-11-25`, accepting servers that negotiate `2025-06-18`, `2025-03-26`, or `2024-11-05`
- the stateless revision `2026-07-28` for servers that reject `initialize` (see [Protocol versions](#protocol-versions)), with `server/discover`, multi round-trip requests, and the `Mcp-*` HTTP headers
- initialization and `notifications/initialized`
- ping
- paginated `tools/list`
- `tools/call`, including structured content
- progress notifications and timeout renewal
- request cancellation
- Streamable HTTP sessions, the server-to-client GET stream with reconnection, and resumption of dropped response streams with `Last-Event-ID`
- stdio shutdown per the spec (close stdin, then SIGTERM, then SIGKILL), applied to the server's whole process group
- stdio over a caller-provided pipe (`PipeTransport`)
- server `ping` and `roots/list` requests
- logging and tool-list-change notifications through the generic notification API
- OAuth protected-resource and authorization-server discovery
- PKCE authorization code flow, dynamic client registration, token refresh (one refresh shared by concurrent 401s), and step-up authorization for `insufficient_scope`

Batch JSON-RPC messages, legacy HTTP+SSE, servers, sampling, and tasks are outside the initial core.

## Testing

`./packages/mcp/dist/testing/index.js` exports `createInMemoryTransportPair()` for client and adapter tests.
