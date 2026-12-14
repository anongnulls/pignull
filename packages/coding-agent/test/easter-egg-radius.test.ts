import type { TUI } from "@earendil-works/pi-tui";
import { describe, expect, it, vi } from "vitest";
import { ArminComponent } from "../src/modes/interactive/components/index.ts";
import { EarendilAnnouncementComponent } from "../src/modes/interactive/components/earendil-announcement.ts";

describe("compatibility components", () => {
	it("does not reserve space, request an overlay or start an animation", () => {
		const ui = { requestRender: vi.fn(), showOverlay: vi.fn() };
		const interval = vi.spyOn(globalThis, "setInterval");
		try {
			const component = new ArminComponent(ui as unknown as TUI);
			for (const width of [1, 80, 120]) {
				component.invalidate();
				expect(component.render(width)).toEqual([]);
				expect(new EarendilAnnouncementComponent().render(width)).toEqual([]);
			}
			component.dispose();
			component.dispose();
			expect(interval).not.toHaveBeenCalled();
			expect(ui.requestRender).not.toHaveBeenCalled();
			expect(ui.showOverlay).not.toHaveBeenCalled();
		} finally {
			interval.mockRestore();
		}
	});
});
