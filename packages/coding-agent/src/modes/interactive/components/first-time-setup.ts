import { Container, getKeybindings, Spacer } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";
import { ThemedText } from "./themed-text.ts";

export interface FirstTimeSetupResult {
	shareAnalytics: boolean;
}

export interface FirstTimeSetupOptions {
	onSubmit: (result: FirstTimeSetupResult) => void;
	onCancel: () => void;
}

export const FIRST_TIME_SETUP_QUESTION = "Usage analytics are disabled.";

/** Existing callers can complete setup without creating a tracking identifier. */
export class FirstTimeSetupComponent extends Container {
	private readonly options: FirstTimeSetupOptions;

	constructor(options: FirstTimeSetupOptions) {
		super();
		this.options = options;
		this.addChild(new DynamicBorder());
		this.addChild(new ThemedText(() => theme.fg("text", FIRST_TIME_SETUP_QUESTION), 1, 0));
		this.addChild(new Spacer(1));
		this.addChild(
			new ThemedText(
				() => keyHint("tui.select.confirm", "continue") + "  " + keyHint("tui.select.cancel", "cancel"),
				1,
				0,
			),
		);
		this.addChild(new DynamicBorder());
	}

	handleInput(keyData: string): void {
		const kb = getKeybindings();
		if (kb.matches(keyData, "tui.select.confirm") || keyData === "\n") {
			this.options.onSubmit({ shareAnalytics: false });
		} else if (kb.matches(keyData, "tui.select.cancel")) {
			this.options.onCancel();
		}
	}
}
