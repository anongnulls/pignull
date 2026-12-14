import type { AgentState } from "@earendil-works/pi-agent-core";
import { type Color, colorToHex, colorToRgb } from "@earendil-works/pi-tui";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { basename, join } from "path";
import { APP_NAME, getExportTemplateDir } from "../../config.ts";
import { getExportTheme, getThemeExportColors, SYSTEM_THEME_NAME } from "../../modes/interactive/theme/theme.ts";
import { normalizePath, resolvePath } from "../../utils/paths.ts";
import type { ToolDefinition } from "../extensions/types.ts";
import type { SessionEntry } from "../session-manager.ts";
import { SessionManager } from "../session-manager.ts";

/**
 * Interface for rendering custom tools to HTML.
 * Used by agent-session to pre-render extension tool output.
 */
export interface ToolHtmlRenderer {
	/** Render a tool call to HTML. Returns undefined if tool has no custom renderer. */
	renderCall(toolCallId: string, toolName: string, args: unknown): string | undefined;
	/** Render a tool result to HTML. Returns collapsed/expanded or undefined if tool has no custom renderer. */
	renderResult(
		toolCallId: string,
		toolName: string,
		result: Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
		details: unknown,
		isError: boolean,
	): { collapsed?: string; expanded?: string } | undefined;
}

/** Pre-rendered HTML for a custom tool call and result */
interface RenderedToolHtml {
	callHtml?: string;
	resultHtmlCollapsed?: string;
	resultHtmlExpanded?: string;
}

export interface ExportOptions {
	outputPath?: string;
	themeName?: string;
	/** Optional tool renderer for custom tools */
	toolRenderer?: ToolHtmlRenderer;
}

/** Calculate relative luminance of a color (0-1, higher = lighter). */
function getLuminance(r: number, g: number, b: number): number {
	const toLinear = (c: number) => {
		const s = c / 255;
		return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** Derive backgrounds for themes that don't specify their own export colors. */
function deriveExportColors(base: Color) {
	const { r, g, b } = colorToRgb(base);
	const brightness = (factor: number) =>
		`rgb(${Math.round(r * factor)}, ${Math.round(g * factor)}, ${Math.round(b * factor)})`;

	if (getLuminance(r, g, b) > 0.5) {
		return {
			pageBg: brightness(0.96),
			cardBg: colorToHex(base),
			infoBg: `rgb(${Math.min(255, r + 10)}, ${Math.min(255, g + 5)}, ${Math.max(0, b - 20)})`,
		};
	}
	return {
		pageBg: brightness(0.7),
		cardBg: brightness(0.85),
		infoBg: `rgb(${Math.min(255, r + 20)}, ${Math.min(255, g + 15)}, ${b})`,
	};
}

function resolveExportTheme(themeName?: string, systemAppearance?: "light" | "dark") {
	const theme = getExportTheme(themeName, systemAppearance);
	const monochrome = theme.isMonochromeCanvas ? theme.appearance : undefined;
	// Code panels need the secondary shade for comments and quotes to reach 4.5:1 contrast.
	const colors = monochrome ? { ...theme.colors, syntaxComment: theme.colors.muted } : theme.colors;
	const lines = Object.entries(colors).map(([key, value]) => `--${key}: ${colorToHex(value)};`);

	const explicit = monochrome ? {} : getThemeExportColors(themeName);
	const backgrounds = monochrome === "dark"
		? { pageBg: "#000000", cardBg: "#0d0d0d", infoBg: "#0d0d0d" }
		: monochrome === "light"
			? { pageBg: "#ffffff", cardBg: "#f5f5f5", infoBg: "#f5f5f5" }
			: deriveExportColors(colors.userMessageBg);
	const pageBg = explicit.pageBg ?? backgrounds.pageBg;
	const cardBg = explicit.cardBg ?? backgrounds.cardBg;
	const infoBg = explicit.infoBg ?? backgrounds.infoBg;
	lines.push(`--exportPageBg: ${pageBg};`, `--exportCardBg: ${cardBg};`, `--exportInfoBg: ${infoBg};`);
	return { monochrome, system: theme.name === SYSTEM_THEME_NAME, themeVars: lines.join("\n      ") };
}

interface SessionData {
	header: ReturnType<SessionManager["getHeader"]>;
	entries: ReturnType<SessionManager["getEntries"]>;
	leafId: string | null;
	systemPrompt?: string;
	tools?: Array<Pick<ToolDefinition, "name" | "description" | "parameters">>;
	/** Pre-rendered HTML for custom tool calls/results, keyed by tool call ID */
	renderedTools?: Record<string, RenderedToolHtml>;
}

/**
 * Core HTML generation logic shared by both export functions.
 */
function generateHtml(sessionData: SessionData, themeName?: string): string {
	const templateDir = getExportTemplateDir();
	const template = readFileSync(join(templateDir, "template.html"), "utf-8");
	const templateCss = readFileSync(join(templateDir, "template.css"), "utf-8");
	const templateJs = readFileSync(join(templateDir, "template.js"), "utf-8");
	const markedJs = readFileSync(join(templateDir, "vendor", "marked.min.js"), "utf-8");
	const markedCjkFriendlyJs = readFileSync(join(templateDir, "vendor", "marked-cjk-friendly.min.js"), "utf-8");
	const hljsJs = readFileSync(join(templateDir, "vendor", "highlight.min.js"), "utf-8");

	const { monochrome, system, themeVars } = resolveExportTheme(themeName);
	// A system export follows the viewer. Fixed themes keep their own colors on every display.
	let alternate = "";
	if (monochrome && system) {
		const other = monochrome === "dark" ? "light" : "dark";
		const vars = resolveExportTheme(SYSTEM_THEME_NAME, other).themeVars;
		alternate = `@media (prefers-color-scheme: ${other}) {
      html[data-monochrome] {
        ${vars}
        color-scheme: ${other};
        --pill-bg: ${other === "light" ? "rgba(0, 0, 0, 0.07)" : "rgba(255, 255, 255, 0.10)"};
        --scrim: ${other === "light" ? "rgba(255, 255, 255, 0.72)" : "rgba(0, 0, 0, 0.68)"};
      }
      html[data-monochrome] .ansi-rendered span {
        color: var(--toolOutput) !important;
        background-color: transparent !important;
      }
    }`;
	}

	// Base64 encode session data to avoid escaping issues
	const sessionDataBase64 = Buffer.from(JSON.stringify(sessionData)).toString("base64");

	// Every value is passed through a function: a replacement string expands "$$" and "$&", which the
	// viewer script ("$${totalCost...}") and highlight.js contain, so they would be inserted changed.

	// Build the CSS with theme variables injected
	const css = templateCss
		.replace("{{THEME_VARS}}", () => themeVars)
		.replace("{{ALTERNATE_SCHEME}}", () => alternate);

	return template
		.replace("{{APPEARANCE}}", () => (monochrome ? ` data-monochrome="${monochrome}"` : ""))
		.replace("{{CSS}}", () => css)
		.replace("{{JS}}", () => templateJs)
		.replace("{{SESSION_DATA}}", () => sessionDataBase64)
		.replace("{{MARKED_JS}}", () => markedJs)
		.replace("{{MARKED_CJK_FRIENDLY_JS}}", () => markedCjkFriendlyJs)
		.replace("{{HIGHLIGHT_JS}}", () => hljsJs);
}

/** Tools rendered directly by the HTML template (not pre-rendered via TUI→ANSI→HTML pipeline) */
const TEMPLATE_RENDERED_TOOLS = new Set(["bash", "read", "write", "edit", "ls"]);

/**
 * Pre-render custom tools to HTML using their TUI renderers.
 */
function preRenderCustomTools(
	entries: SessionEntry[],
	toolRenderer: ToolHtmlRenderer,
): Record<string, RenderedToolHtml> {
	const renderedTools: Record<string, RenderedToolHtml> = {};

	for (const entry of entries) {
		if (entry.type !== "message") continue;
		const msg = entry.message;

		// Find tool calls in assistant messages
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const block of msg.content) {
				if (block.type === "toolCall" && !TEMPLATE_RENDERED_TOOLS.has(block.name)) {
					const callHtml = toolRenderer.renderCall(block.id, block.name, block.arguments);
					if (callHtml) {
						renderedTools[block.id] = { callHtml };
					}
				}
			}
		}

		// Find tool results
		if (msg.role === "toolResult" && msg.toolCallId) {
			const toolName = msg.toolName || "";
			// Only render if we have a pre-rendered call OR it's not template-rendered
			const existing = renderedTools[msg.toolCallId];
			if (existing || !TEMPLATE_RENDERED_TOOLS.has(toolName)) {
				const rendered = toolRenderer.renderResult(
					msg.toolCallId,
					toolName,
					msg.content,
					msg.details,
					msg.isError || false,
				);
				if (rendered) {
					renderedTools[msg.toolCallId] = {
						...existing,
						resultHtmlCollapsed: rendered.collapsed,
						resultHtmlExpanded: rendered.expanded,
					};
				}
			}
		}
	}

	return renderedTools;
}

/**
 * Export session to HTML using SessionManager and AgentState.
 * Used by TUI's /export command.
 */
export async function exportSessionToHtml(
	sm: SessionManager,
	state?: AgentState,
	options?: ExportOptions | string,
): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};

	const sessionFile = sm.getSessionFile();
	if (!sessionFile) {
		throw new Error("Cannot export in-memory session to HTML");
	}
	if (!existsSync(sessionFile)) {
		throw new Error("Nothing to export yet - start a conversation first");
	}

	const entries = sm.getEntries();

	// Pre-render custom tools if a tool renderer is provided
	let renderedTools: Record<string, RenderedToolHtml> | undefined;
	if (opts.toolRenderer) {
		renderedTools = preRenderCustomTools(entries, opts.toolRenderer);
		// Only include if we actually rendered something
		if (Object.keys(renderedTools).length === 0) {
			renderedTools = undefined;
		}
	}

	const sessionData: SessionData = {
		header: sm.getHeader(),
		entries,
		leafId: sm.getLeafId(),
		systemPrompt: state?.systemPrompt,
		tools: state?.tools?.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
		renderedTools,
	};

	const html = generateHtml(sessionData, opts.themeName);

	let outputPath = opts.outputPath ? normalizePath(opts.outputPath) : undefined;
	if (!outputPath) {
		const sessionBasename = basename(sessionFile, ".jsonl");
		outputPath = `${APP_NAME}-session-${sessionBasename}.html`;
	}

	writeFileSync(outputPath, html, { encoding: "utf8", mode: 0o600 });
	return outputPath;
}

/**
 * Export session file to HTML (standalone, without AgentState).
 * Used by CLI for exporting arbitrary session files.
 */
export async function exportFromFile(inputPath: string, options?: ExportOptions | string): Promise<string> {
	const opts: ExportOptions = typeof options === "string" ? { outputPath: options } : options || {};
	const resolvedInputPath = resolvePath(inputPath);

	if (!existsSync(resolvedInputPath)) {
		throw new Error(`File not found: ${resolvedInputPath}`);
	}

	const sm = SessionManager.open(resolvedInputPath);

	const sessionData: SessionData = {
		header: sm.getHeader(),
		entries: sm.getEntries(),
		leafId: sm.getLeafId(),
		systemPrompt: undefined,
		tools: undefined,
	};

	const html = generateHtml(sessionData, opts.themeName);

	let outputPath = opts.outputPath ? normalizePath(opts.outputPath) : undefined;
	if (!outputPath) {
		const inputBasename = basename(resolvedInputPath, ".jsonl");
		outputPath = `${APP_NAME}-session-${inputBasename}.html`;
	}

	writeFileSync(outputPath, html, { encoding: "utf8", mode: 0o600 });
	return outputPath;
}
