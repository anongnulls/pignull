// Requires GitHub CLI (`gh`) and a GitHub repository checkout.
// Run /issues-refresh to load open issues. All # completions use the session cache.

import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	fuzzyFilter,
} from "@earendil-works/pi-tui";

type GitHubIssue = {
	number: number;
	title: string;
	state: string;
};

type RepoResolution = { ok: true; repo: string } | { ok: false; error: string };

const run = promisify(execFile);
const MAX_ISSUES = 100;
const MAX_SUGGESTIONS = 20;

function extractIssueToken(textBeforeCursor: string): string | undefined {
	const match = textBeforeCursor.match(/(?:^|[ \t])#([^\s#]*)$/);
	return match?.[1];
}

function parseGitHubRepo(remoteUrl: string): string | undefined {
	const sshMatch = remoteUrl.match(/^git@github\.com:([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+?)(?:\.git)?$/);
	if (sshMatch) {
		return sshMatch[1];
	}

	const httpsMatch = remoteUrl.match(/^https?:\/\/github\.com\/([a-zA-Z0-9-]+\/[a-zA-Z0-9._-]+?)(?:\.git)?$/);
	if (httpsMatch) {
		return httpsMatch[1];
	}

	return undefined;
}

async function resolveGitHubRepo(pi: ExtensionAPI, cwd: string): Promise<RepoResolution> {
	const result = await pi.exec("git", ["remote", "-v"], { cwd, timeout: 5_000 });
	if (result.code !== 0) {
		return { ok: false, error: "github-issue-autocomplete: cwd is not a git repository" };
	}

	for (const line of result.stdout.split("\n")) {
		const columns = line.trim().split(/\s+/);
		const remoteUrl = columns[1];
		if (!remoteUrl) {
			continue;
		}
		const repo = parseGitHubRepo(remoteUrl);
		if (repo) {
			return { ok: true, repo };
		}
	}

	return { ok: false, error: "github-issue-autocomplete: cwd is not a GitHub repository" };
}

function formatIssueItem(issue: GitHubIssue): AutocompleteItem {
	return {
		value: `#${issue.number}`,
		label: `#${issue.number}`,
		description: `[${issue.state.toLowerCase()}] ${issue.title}`,
	};
}

function filterIssues(issues: GitHubIssue[], query: string): AutocompleteItem[] {
	if (!query.trim()) {
		return issues.slice(0, MAX_SUGGESTIONS).map(formatIssueItem);
	}

	if (/^\d+$/.test(query)) {
		const numericMatches = issues
			.filter((issue) => String(issue.number).startsWith(query))
			.slice(0, MAX_SUGGESTIONS)
			.map(formatIssueItem);
		if (numericMatches.length > 0) {
			return numericMatches;
		}
	}

	return fuzzyFilter(issues, query, (issue) => `${issue.number} ${issue.title}`)
		.slice(0, MAX_SUGGESTIONS)
		.map(formatIssueItem);
}

function createIssueAutocompleteProvider(
	current: AutocompleteProvider,
	getIssues: () => GitHubIssue[],
): AutocompleteProvider {
	return {
		async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
			const currentLine = lines[cursorLine] ?? "";
			const textBeforeCursor = currentLine.slice(0, cursorCol);
			const token = extractIssueToken(textBeforeCursor);
			if (token === undefined) {
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}

			const issues = getIssues();
			if (options.signal.aborted || issues.length === 0) {
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}

			const suggestions = filterIssues(issues, token);
			if (suggestions.length === 0) {
				return current.getSuggestions(lines, cursorLine, cursorCol, options);
			}

			return {
				items: suggestions,
				prefix: `#${token}`,
			};
		},

		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
		},

		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	};
}

export default function (pi: ExtensionAPI): void {
	let issues: GitHubIssue[] = [];
	let loading: AbortController | undefined;

	const clear = () => {
		loading?.abort();
		loading = undefined;
		issues = [];
	};

	pi.on("session_shutdown", clear);
	pi.on("session_start", (_event, ctx) => {
		clear();
		ctx.ui.addAutocompleteProvider((current) => createIssueAutocompleteProvider(current, () => issues));
	});

	pi.registerCommand("issues-refresh", {
		description: "Fetch open issues from GitHub for local # completions",
		handler: async (_args, ctx) => {
			clear();
			const controller = new AbortController();
			loading = controller;
			const { signal } = controller;

			try {
				const resolved = await resolveGitHubRepo(pi, ctx.cwd);
				if (signal.aborted) return;
				if (!resolved.ok) {
					ctx.ui.notify(resolved.error, "error");
					return;
				}

				const repo = `github.com/${resolved.repo}`;
				ctx.ui.notify(`Fetching open issues for ${repo}`, "info");
				const { stdout } = await run(
					"gh",
					["issue", "list", "--repo", repo, "--state", "open", "--limit", String(MAX_ISSUES), "--json", "number,title,state"],
					{
						cwd: ctx.cwd,
						signal,
						timeout: 5_000,
						env: { ...process.env, GH_NO_UPDATE_NOTIFIER: "1", GH_PROMPT_DISABLED: "1" },
					},
				);
				if (signal.aborted) return;
				const result = JSON.parse(stdout);
				if (!Array.isArray(result)) throw new Error("Expected an issue list");
				issues = result;
				ctx.ui.notify(`Loaded ${issues.length} open issues from ${repo}`, "info");
			} catch {
				if (!signal.aborted) ctx.ui.notify("Could not load issues. Check Git and GitHub CLI access.", "error");
			} finally {
				if (loading === controller) loading = undefined;
			}
		},
	});
}
