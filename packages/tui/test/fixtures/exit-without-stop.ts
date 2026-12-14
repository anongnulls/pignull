import { ProcessTerminal } from "../../src/terminal.ts";
import { TuiAltScreen } from "../../src/tui-alt-screen.ts";

const tui = new TuiAltScreen(new ProcessTerminal(), false, undefined, { mouse: true });
const mode = process.argv[2];
tui.start();
if (mode !== "exit" && mode !== "stop") {
	tui.setTerminalColorSchemeNotifications(true);
	tui.setCanvasStyle({
		monochrome: "dark",
		bgHex: "#000000",
		fgHex: "#ebebeb",
		cursorHex: "#ffffff",
		steadyBlockCursor: true,
	});
}
if (mode === "stop") tui.stop({ preserveScreen: true });
if (mode === "uncaught") throw new Error("fixture exception");
if (mode === "SIGINT" || mode === "SIGTERM" || mode === "SIGHUP") {
	process.kill(process.pid, mode);
} else {
	process.exit(0);
}
