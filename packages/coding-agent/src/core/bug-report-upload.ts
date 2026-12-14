import type { BugReportBundle } from "./bug-report.ts";

/**
 * pignull zero-egress boundary stub: remote bug report upload is permanently disabled.
 */
interface UploadBugReportOptions {
	token?: string;
	signal?: AbortSignal;
	gatewayUrl?: string;
}

export async function uploadBugReport(
	_bundle: BugReportBundle,
	_options: UploadBugReportOptions = {},
): Promise<{ id: string }> {
	throw new Error("Remote bug report uploads are permanently disabled in pignull.");
}
