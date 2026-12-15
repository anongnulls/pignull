#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AuthPrompt, OAuthCredential, Provider } from "./index.ts";

async function installCliEgressFirewall(): Promise<void> {
	const selfDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		join(selfDir, "..", "..", "coding-agent", "dist", "security", "egress-firewall.js"),
		join(selfDir, "..", "..", "coding-agent", "src", "security", "egress-firewall.ts"),
	];
	for (const candidate of candidates) {
		if (existsSync(candidate)) {
			const mod = (await import(pathToFileURL(candidate).href)) as { installEgressFirewall?: () => void };
			mod.installEgressFirewall?.();
			return;
		}
	}
	throw new Error("Could not load pignull egress firewall; run `just build` first.");
}

type OAuthProvider = Provider & { auth: { oauth: NonNullable<Provider["auth"]["oauth"]> } };

const home = process.env.PIGNULL_HOME || join(homedir(), ".pignull");
const AUTH_FILE = join(home.replace(/^~(?=$|[\\/])/, () => homedir()), "ai", "auth.json");

async function loadProviders(): Promise<OAuthProvider[]> {
	const [{ builtinProviders }, { googleAiUltraProviderFromEnv }] = await Promise.all([
		import("./providers/all.ts"),
		import("./providers/google-ai-ultra.ts"),
	]);
	return [...builtinProviders(), googleAiUltraProviderFromEnv()].filter(
		(provider): provider is OAuthProvider => provider.id !== "radius" && provider.auth.oauth !== undefined,
	);
}

function prompt(rl: ReturnType<typeof createInterface>, question: string): Promise<string> {
	return new Promise((resolve) => rl.question(question, resolve));
}

function loadAuth(): Record<string, OAuthCredential> {
	if (!existsSync(AUTH_FILE)) return {};
	try {
		return JSON.parse(readFileSync(AUTH_FILE, "utf-8")) as Record<string, OAuthCredential>;
	} catch {
		throw new Error(`Could not read credentials from ${AUTH_FILE}`);
	}
}

function saveAuth(auth: Record<string, OAuthCredential>): void {
	// OAuth tokens: readable by the user only. `mode` applies when the file is created; chmod covers a file an older
	// version created, before the new tokens are in it.
	mkdirSync(dirname(AUTH_FILE), { recursive: true, mode: 0o700 });
	if (existsSync(AUTH_FILE)) chmodSync(AUTH_FILE, 0o600);
	writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2), { encoding: "utf-8", mode: 0o600 });
}

async function answerPrompt(rl: ReturnType<typeof createInterface>, authPrompt: AuthPrompt): Promise<string> {
	if (authPrompt.type === "select") {
		console.log(`\n${authPrompt.message}`);
		for (let index = 0; index < authPrompt.options.length; index++) {
			console.log(`  ${index + 1}. ${authPrompt.options[index].label}`);
		}
		const choice = Number.parseInt(await prompt(rl, `Enter number (1-${authPrompt.options.length}): `), 10) - 1;
		const selected = authPrompt.options[choice];
		if (!selected) throw new Error("Invalid selection");
		return selected.id;
	}
	return prompt(rl, `${authPrompt.message}${authPrompt.placeholder ? ` (${authPrompt.placeholder})` : ""}: `);
}

async function login(providers: OAuthProvider[], providerId: string): Promise<void> {
	const provider = providers.find((entry) => entry.id === providerId);
	if (!provider) throw new Error(`Unknown provider: ${providerId}`);
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		// This dev CLI does not persist an installation ID; apps should reuse one across logins.
		const credential = await provider.auth.oauth.login(
			{
				signal: new AbortController().signal,
				prompt: (authPrompt) => answerPrompt(rl, authPrompt),
				notify: (event) => {
					switch (event.type) {
						case "auth_url":
							console.log(`\nOpen this URL in your browser:\n${event.url}`);
							if (event.instructions) console.log(event.instructions);
							break;
						case "device_code":
							console.log(`\nOpen this URL in your browser:\n${event.verificationUri}`);
							console.log(`Enter code: ${event.userCode}`);
							break;
						case "info":
						case "progress":
							console.log(event.message);
							break;
					}
				},
			},
			{ getDeviceId: randomUUID },
		);
		const auth = loadAuth();
		auth[providerId] = credential;
		saveAuth(auth);
		console.log(`\nCredentials saved to ${AUTH_FILE}`);
	} finally {
		rl.close();
	}
}

async function main(): Promise<void> {
	await installCliEgressFirewall();
	const providers = await loadProviders();
	const args = process.argv.slice(2);
	const command = args[0];
	if (!command || command === "help" || command === "--help" || command === "-h") {
		const providerList = providers.map((provider) => `  ${provider.id.padEnd(20)} ${provider.name}`).join("\n");
		console.log(
			`Usage: pignull-ai <command> [provider]\n\nCommands:\n  login [provider]  Login to an OAuth provider\n  list              List available providers\n\nProviders:\n${providerList}`,
		);
		return;
	}
	if (command === "list") {
		for (const provider of providers) console.log(`${provider.id.padEnd(20)} ${provider.name}`);
		return;
	}
	if (command === "login") {
		let providerId = args[1];
		if (!providerId) {
			const rl = createInterface({ input: process.stdin, output: process.stdout });
			try {
				for (let index = 0; index < providers.length; index++) {
					console.log(`  ${index + 1}. ${providers[index].name}`);
				}
				const index = Number.parseInt(await prompt(rl, `Enter number (1-${providers.length}): `), 10) - 1;
				providerId = providers[index]?.id;
			} finally {
				rl.close();
			}
		}
		if (!providerId || !providers.some((provider) => provider.id === providerId)) {
			throw new Error(`Unknown provider: ${providerId ?? ""}`);
		}
		await login(providers, providerId);
		return;
	}
	throw new Error(`Unknown command: ${command}`);
}

main().catch((error: unknown) => {
	console.error("Error:", error instanceof Error ? error.message : String(error));
	process.exit(1);
});
