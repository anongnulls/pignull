import type { Component, TUI } from "@earendil-works/pi-tui";

/** Retained for extensions that import the former animated component. */
export class ArminComponent implements Component {
	constructor(_ui: TUI) {}

	invalidate(): void {}

	render(_width: number): string[] {
		return [];
	}

	dispose(): void {}
}
