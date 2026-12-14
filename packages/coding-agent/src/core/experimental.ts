export function areExperimentalFeaturesEnabled(): boolean {
	return process.env.PIGNULL_EXPERIMENTAL === "1";
}
