import { Container, hyperlink, type TUI } from "@earendil-works/pi-tui";
import { copyToClipboard } from "../../../utils/clipboard.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";
import { ThemedText } from "./themed-text.ts";

/**
 * A sign-in URL with a click hint and a copy hint. Hosts call `copy()` when `app.message.copy` is
 * pressed, since a long URL wraps and often cannot be selected or clicked as a whole (SSH, tmux).
 */
export class AuthUrlComponent extends Container {
	readonly url: string;
	private readonly tui: TUI;
	private readonly hint: ThemedText;
	private suffix = () => keyHint("app.message.copy", "to copy");

	constructor(tui: TUI, url: string) {
		super();
		this.tui = tui;
		this.url = url;
		this.addChild(new ThemedText(() => theme.fg("accent", hyperlink(url, url)), 1, 0));
		const clickHint = process.platform === "darwin" ? "Cmd+click to open" : "Ctrl+click to open";
		this.hint = new ThemedText(
			() => `${theme.fg("dim", hyperlink(clickHint, this.url))} ${theme.fg("dim", "•")} ${this.suffix()}`,
			1,
			0,
		);
		this.addChild(this.hint);
	}

	async copy(): Promise<void> {
		try {
			await copyToClipboard(this.url);
			this.suffix = () => theme.fg("success", "Copied URL to clipboard");
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.suffix = () => theme.fg("error", message);
		}
		this.hint.invalidate();
		this.tui.requestRender();
	}
}
