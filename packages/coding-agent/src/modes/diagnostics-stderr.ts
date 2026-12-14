// Writes runtime diagnostics to stderr for the CLI and the non-interactive modes.
import chalk from "chalk";
import type { AgentSessionRuntimeDiagnostic } from "../core/agent-session-services.ts";

/** Print each diagnostic to stderr in pure monochrome (bold errors, dim warnings/info). */
export function writeDiagnosticsToStderr(diagnostics: readonly AgentSessionRuntimeDiagnostic[]): void {
	for (const diagnostic of diagnostics) {
		const style = diagnostic.type === "error" ? chalk.bold : chalk.dim;
		const prefix = diagnostic.type === "error" ? "Error: " : diagnostic.type === "warning" ? "Warning: " : "";
		console.error(style(`${prefix}${diagnostic.message}`));
	}
}
