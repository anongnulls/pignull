import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import subagentExtension from "../../../examples/extensions/subagent/index.ts";
import { CONFIG_DIR_NAME } from "../../../src/config.ts";
import type { ExtensionUIContext } from "../../../src/core/extensions/index.ts";
import { createHarness, getMessageText } from "../harness.ts";

interface RunOptions {
	trusted: boolean;
	confirmResult?: boolean;
}

async function runProjectAgent(options: RunOptions): Promise<{ confirmCalls: number; toolResult: string }> {
	const harness = await createHarness({ extensionFactories: [subagentExtension] });
	const confirm = vi.fn(async () => options.confirmResult ?? false);

	try {
		vi.stubEnv("PIGNULL_HOME", join(harness.tempDir, "profile"));
		const agentsDir = join(harness.tempDir, CONFIG_DIR_NAME, "agents");
		mkdirSync(agentsDir, { recursive: true });
		writeFileSync(
			join(agentsDir, "project-agent.md"),
			"---\nname: project-agent\ndescription: Project test agent\n---\n\nHandle the delegated task.\n",
		);
		harness.settingsManager.setProjectTrusted(options.trusted);

		await harness.session.bindExtensions({
			uiContext: { confirm } as unknown as ExtensionUIContext,
			mode: "tui",
		});

		harness.setResponses([
			fauxAssistantMessage(
				fauxToolCall("subagent", {
					agent: "project-agent",
					task: "Test project trust",
					agentScope: "project",
					cwd: join(harness.tempDir, "missing-cwd"),
				}),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("Delegate this task");

		const toolResult = harness.session.messages.find((message) => message.role === "toolResult");
		return {
			confirmCalls: confirm.mock.calls.length,
			toolResult: getMessageText(toolResult),
		};
	} finally {
		harness.cleanup();
	}
}

describe("regression #8261: subagent project trust", () => {
	it("skips per-call confirmation for trusted projects", async () => {
		const result = await runProjectAgent({ trusted: true });

		expect(result.confirmCalls).toBe(0);
		// The missing task directory makes spawn fail only after trust and discovery succeed.
		expect(result.toolResult).toContain("Failed to spawn subagent");
	});

	it("keeps confirmation for untrusted interactive projects", async () => {
		const result = await runProjectAgent({ trusted: false, confirmResult: false });

		expect(result.confirmCalls).toBe(1);
		expect(result.toolResult).toContain("Canceled: project-local agents not approved.");
	});
});
