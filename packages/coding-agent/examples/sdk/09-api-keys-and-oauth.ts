/**
 * API Keys and OAuth
 *
 * Configure provider auth through ModelRuntime.
 */

import { join } from "node:path";
import { createAgentSession, getAgentDir, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

const modelRuntime = await ModelRuntime.create();
const { session: defaultAuthSession } = await createAgentSession({
	sessionManager: SessionManager.inMemory(),
	modelRuntime,
});
console.log("Session with default model runtime");
defaultAuthSession.dispose();

const agentDir = join(getAgentDir(), "sdk-example");
const customRuntime = await ModelRuntime.create({
	authPath: join(agentDir, "auth.json"),
	modelsPath: join(agentDir, "models.json"),
});
const { session: customAuthSession } = await createAgentSession({
	agentDir,
	sessionManager: SessionManager.inMemory(),
	modelRuntime: customRuntime,
});
console.log("Session with custom auth and models locations");
customAuthSession.dispose();

if (process.env.MY_ANTHROPIC_KEY) {
	await modelRuntime.setRuntimeApiKey("anthropic", process.env.MY_ANTHROPIC_KEY);
	const { session: runtimeKeySession } = await createAgentSession({
		sessionManager: SessionManager.inMemory(),
		modelRuntime,
	});
	console.log("Session with runtime API key override");
	runtimeKeySession.dispose();
} else {
	console.log("Skipping the optional runtime key override. MY_ANTHROPIC_KEY is unset.");
}
