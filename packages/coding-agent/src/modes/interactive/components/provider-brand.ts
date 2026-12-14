/**
 * Pure monochrome provider styling for pignull selectors (achromatic grayscale, zero 20fps
 * animated timers, zero chromatic brand shimmers).
 */

import type { TUI } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

/** Styles `text` for selector rendering (static monochrome in pignull). */
export type ProviderBrandStyle = (text: string, elapsedMs: number) => string;

/** Returns undefined in pignull so selectors render every provider in pure monochrome. */
export function getProviderBrandStyle(_providerId: string): ProviderBrandStyle | undefined {
	return undefined;
}

/** Static pure monochrome fallback (replaces upstream chromatic shimmer). */
export function radiusShimmer(text: string, _elapsedMs: number): string {
	return theme.bold(theme.fg("accent", text));
}

/** No-op in pignull: zero 20fps animation timers or idle render loops. */
export function startBrandAnimation(_tui: TUI, _isAnimating: () => boolean): () => void {
	return () => {};
}
