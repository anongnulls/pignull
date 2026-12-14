/**
 * A trusted writer can start a model turn by writing a message to this file.
 * Keep write access private and use one active session per agent directory.
 *
 *   echo "Run the tests" > "${PIGNULL_HOME:-$HOME/.pignull}/agent/agent-trigger.txt"
 */

import * as fs from "node:fs";
import { join } from "node:path";
import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let watcher: fs.FSWatcher | undefined;
	const stop = () => {
		watcher?.close();
		watcher = undefined;
	};

	pi.on("session_shutdown", stop);
	pi.on("session_start", (_event, ctx) => {
		stop();
		const agentDir = getAgentDir();
		const triggerFile = join(agentDir, "agent-trigger.txt");
		fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
		fs.appendFileSync(triggerFile, "", { mode: 0o600 });

		watcher = fs.watch(triggerFile, () => {
			try {
				const content = fs.readFileSync(triggerFile, "utf-8").trim();
				if (!content) return;
				fs.writeFileSync(triggerFile, "");
				pi.sendMessage(
					{
						customType: "file-trigger",
						content: `External trigger: ${content}`,
						display: true,
					},
					{ triggerTurn: true },
				);
			} catch {
				stop();
				ctx.ui.notify("Could not read or clear the trigger file. Watcher stopped.", "error");
			}
		});
		watcher.on("error", () => {
			stop();
			ctx.ui.notify("Could not watch the trigger file.", "error");
		});

		if (ctx.hasUI) {
			ctx.ui.notify(`Watching ${triggerFile}`, "info");
		}
	});
}
