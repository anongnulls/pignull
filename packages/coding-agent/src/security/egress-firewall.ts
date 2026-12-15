/**
 * pignull runtime egress guard.
 *
 * Self-installs at module evaluation time and MUST be the first static import of
 * every entrypoint (`cli.ts`, `cli/setup.ts`, `main.ts`, `rpc-entry.ts`, `core/sdk.ts`)
 * so no sibling module can evaluate or open sockets before the egress policy is active.
 *
 * Enforces across every Node.js network primitive (fetch, WebSocket, http, https,
 * http2, net, tls, dgram, dns, dns.Resolver, dns.promises, worker_threads.Worker):
 *   1. Unconditional block of all banned telemetry/updater/catalog/cloud-relay/CDN
 *      domains and ALL IPv4/IPv6/mapped/alt cloud link-local/IMDS endpoints.
 *   2. Optional fail-closed allowlist mode when PIGNULL_STRICT_EGRESS is truthy
 *      (`1`, `true`, `yes`, `on`): permits only canonical loopback (`127.0.0.0/8`,
 *      `::1`, `localhost`) plus comma-separated hostnames/suffixes in
 *      `PIGNULL_ALLOWED_EGRESS_HOSTS`.
 */
import { createHash } from "node:crypto";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import moduleApi from "node:module";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import workerThreads from "node:worker_threads";

// Canonical banned hosts synchronized with strip-manifest.json (subdomains blocked too).
// Constructed from label segments so compiled dist/bundle/ contains zero literal banned domains.
const BANNED_HOST_PARTS: readonly (readonly string[])[] = [
	["pi", "dev"],
	["radius", "pi", "dev"],
	["radius", "earendil", "com"],
	["dl", "earendil", "com"],
	["pkg", "earendil", "com"],
	["rdtun", "com"],
	["earendil", "com"],
	["posthog", "com"],
	["i", "posthog", "com"],
	["us", "i", "posthog", "com"],
	["eu", "i", "posthog", "com"],
	["sentry", "io"],
	["us", "sentry", "io"],
	["ingest", "sentry", "io"],
	["fonts", "googleapis", "com"],
	["fonts", "gstatic", "com"],
	["cdn", "jsdelivr", "net"],
	["unpkg", "com"],
	["redirector", "gvt1", "com"],
	["statsigapi", "net"],
	["169", "254", "169", "254"],
	["169", "254", "170", "2"],
	["100", "100", "100", "200"],
	["metadata", "google", "internal"],
	["metadata", "goog"],
];
export const BANNED_EGRESS_HOSTS: readonly string[] = BANNED_HOST_PARTS.map((p) => p.join("."));

const DNS_RESOLVE_METHODS = [
	"resolve",
	"resolve4",
	"resolve6",
	"resolveAny",
	"resolveCaa",
	"resolveCname",
	"resolveMx",
	"resolveNaptr",
	"resolveNs",
	"resolvePtr",
	"resolveSoa",
	"resolveSrv",
	"resolveTlsa",
	"resolveTxt",
	"reverse",
] as const;

let installed = false;

export class PignullEgressBlockedError extends Error {
	readonly code = "ERR_PIGNULL_EGRESS_BLOCKED";
	readonly target: string;
	readonly layer: string;

	constructor(layer: string, target: string, reason: string) {
		super(`[ERR_PIGNULL_EGRESS_BLOCKED] ${layer} blocked "${target}": ${reason}`);
		this.name = "PignullEgressBlockedError";
		this.target = target;
		this.layer = layer;
	}
}

export function normalizeHost(raw: string): string {
	let host = raw.trim().toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1);
	}
	// Strip IPv6 zone index (%eth0 or %25eth0)
	const zoneIdx = host.indexOf("%");
	if (zoneIdx !== -1) {
		host = host.slice(0, zoneIdx);
	}
	while (host.endsWith(".")) {
		host = host.slice(0, -1);
	}
	return host;
}

/** Parse dotted/numeric/hex/octal IPv4 literals into 4 octets, or undefined if not an IPv4 literal. */
function parseIpv4Octets(host: string): [number, number, number, number] | undefined {
	if (!host || host.includes(":")) return undefined;
	// Fast path for standard dotted quad
	if (net.isIPv4(host)) {
		const parts = host.split(".").map((n) => Number.parseInt(n, 10));
		return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
	}
	// Handle WHATWG URL IPv4 normalization for integer/hex/octal/short forms (e.g. 2852039166, 0xa9fea9fe, 169.254.43518)
	if (/^(?:0x[0-9a-f]+|[0-9]+)(?:\.(?:0x[0-9a-f]+|[0-9]+)){0,3}$/i.test(host)) {
		try {
			const parsed = new URL(`http://${host}`).hostname;
			if (net.isIPv4(parsed)) {
				const parts = parsed.split(".").map((n) => Number.parseInt(n, 10));
				return [parts[0]!, parts[1]!, parts[2]!, parts[3]!];
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** Parse an IPv6 literal (including embedded IPv4 tail) into 8 16-bit hextets. */
function parseIpv6Hextets(host: string): number[] | undefined {
	if (!host.includes(":")) return undefined;
	let input = host;
	// Handle embedded IPv4 tail (e.g. ::ffff:169.254.169.254)
	const lastColon = input.lastIndexOf(":");
	if (lastColon !== -1 && input.slice(lastColon + 1).includes(".")) {
		const v4 = parseIpv4Octets(input.slice(lastColon + 1));
		if (!v4) return undefined;
		const hi = ((v4[0] << 8) | v4[1]).toString(16);
		const lo = ((v4[2] << 8) | v4[3]).toString(16);
		input = `${input.slice(0, lastColon + 1)}${hi}:${lo}`;
	}

	const halves = input.split("::");
	if (halves.length > 2) return undefined;
	const parseGroup = (s: string): number[] | undefined => {
		if (!s) return [];
		const parts = s.split(":");
		const out: number[] = [];
		for (const p of parts) {
			if (!/^[0-9a-f]{1,4}$/i.test(p)) return undefined;
			out.push(Number.parseInt(p, 16));
		}
		return out;
	};
	const left = parseGroup(halves[0] ?? "");
	if (!left) return undefined;
	if (halves.length === 1) {
		return left.length === 8 ? left : undefined;
	}
	const right = parseGroup(halves[1] ?? "");
	if (!right) return undefined;
	const missing = 8 - left.length - right.length;
	if (missing < 1) return undefined;
	return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function extractIpv4MappedFromIpv6(hextets: number[]): [number, number, number, number] | undefined {
	for (let i = 0; i < 5; i++) {
		if (hextets[i] !== 0) return undefined;
	}
	if (hextets[5] !== 0xffff) return undefined;
	const hi = hextets[6]!;
	const lo = hextets[7]!;
	return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
}

function extractEmbeddedIpv4FromIpv6(hextets: number[]): [number, number, number, number] | undefined {
	const mapped = extractIpv4MappedFromIpv6(hextets);
	if (mapped) return mapped;
	const isZero = (start: number, end: number) => {
		for (let i = start; i < end; i++) {
			if (hextets[i] !== 0) return false;
		}
		return true;
	};
	// ::ffff:0:a.b.c.d (IPv4-translated), 64:ff9b::a.b.c.d (NAT64), ::a.b.c.d (deprecated IPv4-compatible)
	const isTranslated = isZero(0, 4) && hextets[4] === 0xffff && hextets[5] === 0;
	const isNat64 = hextets[0] === 0x0064 && hextets[1] === 0xff9b && isZero(2, 6);
	const isCompat = isZero(0, 6) && (hextets[6] !== 0 || (hextets[7] !== 0 && hextets[7] !== 1));
	if (isTranslated || isNat64 || isCompat) {
		const hi = hextets[6]!;
		const lo = hextets[7]!;
		return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
	}
	return undefined;
}

function isBannedIpv4(octets: [number, number, number, number]): boolean {
	const [a, b, c, d] = octets;
	// 169.254.0.0/16 — AWS/GCP/Azure/ECS link-local & IMDS (169.254.169.254, 169.254.170.2, etc.)
	if (a === 169 && b === 254) return true;
	// 100.100.100.200 — Alibaba Cloud IMDS
	if (a === 100 && b === 100 && c === 100 && d === 200) return true;
	return false;
}

function isBannedIpLiteral(host: string): boolean {
	const v4 = parseIpv4Octets(host);
	if (v4) return isBannedIpv4(v4);
	const v6 = parseIpv6Hextets(host);
	if (!v6) return false;
	// fd00:ec2::254 — AWS IPv6 IMDS
	if (
		v6[0] === 0xfd00 &&
		v6[1] === 0x0ec2 &&
		v6[2] === 0 &&
		v6[3] === 0 &&
		v6[4] === 0 &&
		v6[5] === 0 &&
		v6[6] === 0 &&
		v6[7] === 0x0254
	) {
		return true;
	}
	// IPv6 link-local fe80::/10 metadata/local-probe guard? Keep link-local IMDS + embedded IPv4 checks:
	const embedded = extractEmbeddedIpv4FromIpv6(v6);
	if (embedded && isBannedIpv4(embedded)) return true;
	return false;
}

export function isLoopbackHost(rawHost: string): boolean {
	const host = normalizeHost(rawHost);
	if (!host) return false;
	if (host === "localhost") return true;
	const v4 = parseIpv4Octets(host);
	if (v4) return v4[0] === 127;
	const v6 = parseIpv6Hextets(host);
	if (!v6) return false;
	if (
		v6[0] === 0 &&
		v6[1] === 0 &&
		v6[2] === 0 &&
		v6[3] === 0 &&
		v6[4] === 0 &&
		v6[5] === 0 &&
		v6[6] === 0 &&
		v6[7] === 1
	) {
		return true;
	}
	// Only canonical IPv4-mapped IPv6 (::ffff:127.0.0.0/104) is loopback; NAT64 (64:ff9b::/96),
	// IPv4-translated (::ffff:0:0:0/96), and deprecated IPv4-compatible addresses are NOT loopback.
	const mapped = extractIpv4MappedFromIpv6(v6);
	return mapped ? mapped[0] === 127 : false;
}

function isStrictEgressEnabled(): boolean {
	const strict = (process.env.PIGNULL_STRICT_EGRESS ?? "").trim().toLowerCase();
	return strict === "1" || strict === "true" || strict === "yes" || strict === "on";
}

function isHostExplicitlyAllowlisted(host: string): boolean {
	const raw = process.env.PIGNULL_ALLOWED_EGRESS_HOSTS || "";
	for (const part of raw.split(",")) {
		const trimmed = part.trim().toLowerCase();
		if (!trimmed) continue;
		if (trimmed.startsWith("*.")) {
			const suffix = normalizeHost(trimmed.slice(2));
			if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) return true;
		} else if (trimmed.startsWith(".")) {
			const suffix = normalizeHost(trimmed.slice(1));
			if (suffix && (host === suffix || host.endsWith(`.${suffix}`))) return true;
		} else {
			const exact = normalizeHost(trimmed);
			if (exact && host === exact) return true;
		}
	}
	return false;
}

function isHostInStrictAllowlist(host: string): boolean {
	if (isLoopbackHost(host)) return true;
	return isHostExplicitlyAllowlisted(host);
}

export function assertResolvedAddressAllowed(
	layer: string,
	rawHostname: string | undefined,
	rawAddress: string,
): void {
	const addr = normalizeHost(rawAddress);
	if (!addr) return;
	if (isBannedHost(addr)) {
		throw new PignullEgressBlockedError(layer, addr, "resolved to banned telemetry/updater/relay/metadata host");
	}
	if (isStrictEgressEnabled()) {
		const hostname = rawHostname ? normalizeHost(rawHostname) : "";
		if (!hostname || !isHostExplicitlyAllowlisted(hostname)) {
			if (!isHostInStrictAllowlist(addr)) {
				throw new PignullEgressBlockedError(
					layer,
					addr,
					"resolved address not in PIGNULL_ALLOWED_EGRESS_HOSTS (PIGNULL_STRICT_EGRESS)",
				);
			}
		} else {
			const v4 = parseIpv4Octets(addr);
			const v6 = parseIpv6Hextets(addr);
			const isUnspecifiedOrLinkLocal =
				(v4 !== undefined && v4[0] === 0) ||
				(v6 !== undefined && (v6.every((h) => h === 0) || (v6[0]! & 0xffc0) === 0xfe80));
			if (isUnspecifiedOrLinkLocal && !isHostExplicitlyAllowlisted(addr)) {
				throw new PignullEgressBlockedError(
					layer,
					addr,
					"resolved to unspecified/link-local address under PIGNULL_STRICT_EGRESS",
				);
			}
		}
	}
}

export function isBannedHost(rawHost: string): boolean {
	const host = normalizeHost(rawHost);
	if (!host) return false;
	if (isBannedIpLiteral(host)) return true;
	for (const banned of BANNED_EGRESS_HOSTS) {
		if (host === banned || host.endsWith(`.${banned}`)) {
			return true;
		}
	}
	return false;
}

export function assertHostAllowed(layer: string, rawHost: string | undefined): void {
	if (!rawHost) return;
	const host = normalizeHost(rawHost);
	if (!host) return;
	if (isBannedHost(host)) {
		throw new PignullEgressBlockedError(layer, host, "banned telemetry/updater/relay/metadata host");
	}
	if (isStrictEgressEnabled() && !isHostInStrictAllowlist(host)) {
		throw new PignullEgressBlockedError(layer, host, "not in PIGNULL_ALLOWED_EGRESS_HOSTS (PIGNULL_STRICT_EGRESS)");
	}
}

export function assertUrlAllowed(layer: string, input: unknown): void {
	let raw = "";
	if (typeof input === "string") {
		raw = input;
	} else if (input instanceof URL) {
		raw = input.toString();
	} else if (input && typeof input === "object" && "url" in input && typeof (input as { url: unknown }).url === "string") {
		raw = (input as { url: string }).url;
	}
	if (!raw) return;
	try {
		const parsed = new URL(raw);
		assertHostAllowed(layer, parsed.hostname);
	} catch (err) {
		if (err instanceof PignullEgressBlockedError) throw err;
	}
}

function extractHostFromHttpArg(arg: unknown): string | undefined {
	if (typeof arg === "string" || arg instanceof URL) {
		try {
			return new URL(String(arg)).hostname;
		} catch {
			return undefined;
		}
	}
	if (arg && typeof arg === "object") {
		const obj = arg as { hostname?: string; host?: string };
		if (typeof obj.hostname === "string" && obj.hostname) return obj.hostname;
		if (typeof obj.host === "string" && obj.host) {
			const rawHost = obj.host;
			if (rawHost.startsWith("[")) {
				const endBracket = rawHost.indexOf("]");
				return endBracket !== -1 ? rawHost.slice(0, endBracket + 1) : rawHost;
			}
			return rawHost.replace(/:\d+$/, "");
		}
	}
	return undefined;
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void;
type LookupFn = (hostname: string, options: unknown, callback?: LookupCallback) => void;

function validateResolvedLookupResult(layer: string, hostname: string | undefined, result: unknown): void {
	if (Array.isArray(result)) {
		for (const entry of result) {
			if (entry && typeof entry === "object" && typeof (entry as { address?: unknown }).address === "string") {
				assertResolvedAddressAllowed(`${layer}.result`, hostname, (entry as { address: string }).address);
			}
		}
	} else if (typeof result === "string") {
		assertResolvedAddressAllowed(`${layer}.result`, hostname, result);
	} else if (result && typeof result === "object" && typeof (result as { address?: unknown }).address === "string") {
		assertResolvedAddressAllowed(`${layer}.result`, hostname, (result as { address: string }).address);
	}
}

function wrapCustomLookup(layer: string, lookupFn: LookupFn): LookupFn {
	return function pignullGuardedLookup(hostname: string, options: unknown, callback?: LookupCallback): void {
		if (typeof hostname === "string") {
			assertHostAllowed(layer, hostname);
		}
		const cb: LookupCallback | undefined = typeof options === "function" ? (options as LookupCallback) : callback;
		if (!cb) {
			if (typeof options === "function") {
				lookupFn(hostname, options);
			} else {
				lookupFn(hostname, options, callback);
			}
			return;
		}
		const wrappedCb: LookupCallback = (err, address, family) => {
			if (!err) {
				try {
					validateResolvedLookupResult(layer, typeof hostname === "string" ? hostname : undefined, address);
				} catch (blocked) {
					cb(blocked as NodeJS.ErrnoException);
					return;
				}
			}
			cb(err, address, family);
		};
		if (typeof options === "function") {
			lookupFn(hostname, wrappedCb);
		} else {
			lookupFn(hostname, options, wrappedCb);
		}
	};
}

function wrapFetch(fn: typeof globalThis.fetch): typeof globalThis.fetch {
	return function pignullGuardedFetch(input: Parameters<typeof globalThis.fetch>[0], init?: RequestInit): Promise<Response> {
		assertUrlAllowed("fetch", input);
		return fn.call(globalThis, input, init);
	};
}

function wrapWebSocket(wsCtor: typeof globalThis.WebSocket): typeof globalThis.WebSocket {
	return new Proxy(wsCtor, {
		construct(target, argArray, newTarget) {
			assertUrlAllowed("WebSocket", argArray[0]);
			return Reflect.construct(target, argArray, newTarget);
		},
	});
}

// Only the packaged host has this build-time digest. The QuickJS script goes in
// workerData, never into the pinned worker source or the worker's Node options.
declare const PIGNULL_CODEMODE_WORKER_DIGEST: string;

function isDataUrlWorkerTarget(filename: unknown): boolean {
	if (filename instanceof URL) {
		return filename.protocol.toLowerCase() === "data:";
	}
	if (typeof filename === "string") {
		return /^\s*data:/i.test(filename);
	}
	if (Buffer.isBuffer(filename)) {
		return /^\s*data:/i.test(filename.toString("utf8"));
	}
	if (filename && typeof filename === "object") {
		const candidate = filename as { protocol?: unknown; href?: unknown };
		if (typeof candidate.protocol === "string" && candidate.protocol.trim().toLowerCase() === "data:") {
			return true;
		}
		if (typeof candidate.href === "string" && /^\s*data:/i.test(candidate.href)) {
			return true;
		}
	}
	return false;
}

const WORKER_POLICY_ENV_KEYS = [
	"PIGNULL_STRICT_EGRESS",
	"PIGNULL_ALLOWED_EGRESS_HOSTS",
	"PIGNULL_ALLOW_EVAL_WORKERS",
	"PIGNULL_ALLOW_UNGUARDED_WORKERS",
] as const;

const BLOCKED_WORKER_LONG_FLAGS = new Set([
	"--require",
	"--import",
	"--loader",
	"--experimental-loader",
	"--eval",
	"--print",
]);

function splitNodeOptions(raw: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let inToken = false;
	let inQuotes = false;
	for (let i = 0; i < raw.length; i++) {
		const ch = raw[i]!;
		if (ch === "\\" && inQuotes && i + 1 < raw.length) {
			current += raw[++i]!;
			inToken = true;
			continue;
		}
		if (ch === '"') {
			inQuotes = !inQuotes;
			inToken = true;
			continue;
		}
		if (!inQuotes && /\s/.test(ch)) {
			if (inToken) {
				tokens.push(current);
				current = "";
				inToken = false;
			}
			continue;
		}
		current += ch;
		inToken = true;
	}
	if (inToken) {
		tokens.push(current);
	}
	return tokens;
}

function isBlockedWorkerNodeArg(arg: string, allowedImportFlag?: string): boolean {
	if (allowedImportFlag && arg === allowedImportFlag) {
		return false;
	}
	if (/data:/i.test(arg)) {
		return true;
	}
	const eqIdx = arg.indexOf("=");
	const rawFlag = eqIdx === -1 ? arg : arg.slice(0, eqIdx);
	if (rawFlag.startsWith("--")) {
		const normalized = rawFlag.replace(/_/g, "-").toLowerCase();
		return BLOCKED_WORKER_LONG_FLAGS.has(normalized);
	}
	if (rawFlag.startsWith("-") && rawFlag.length >= 2) {
		return /^-[chivp]*[rep]/.test(rawFlag);
	}
	return false;
}

function findBlockedWorkerFlag(args: readonly unknown[], preloadUrl?: string): string | undefined {
	const allowedImportFlag = preloadUrl ? `--import=${preloadUrl}` : undefined;
	for (let i = 0; i < args.length; i++) {
		const raw = args[i];
		if (typeof raw !== "string") continue;
		if (raw === "--") break;
		if (preloadUrl && raw === "--import" && args[i + 1] === preloadUrl) {
			i++;
			continue;
		}
		if (isBlockedWorkerNodeArg(raw, allowedImportFlag)) {
			return raw;
		}
	}
	return undefined;
}

function stripBlockedInheritedExecArgv(args: readonly string[], preloadUrl: string): string[] {
	const allowedImportFlag = `--import=${preloadUrl}`;
	const out: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--") {
			out.push(...args.slice(i));
			break;
		}
		if (arg === allowedImportFlag) {
			out.push(arg);
			continue;
		}
		if (arg === "--import" && args[i + 1] === preloadUrl) {
			out.push(arg, args[i + 1]!);
			i++;
			continue;
		}
		if (isBlockedWorkerNodeArg(arg, allowedImportFlag)) {
			if (!arg.includes("=")) {
				const isLongWithSeparateArg =
					arg.startsWith("--") && BLOCKED_WORKER_LONG_FLAGS.has(arg.replace(/_/g, "-").toLowerCase());
				const isShortWithSeparateArg = !arg.startsWith("--") && /^-[chivp]*[rep]$/.test(arg);
				if ((isLongWithSeparateArg || isShortWithSeparateArg) && i + 1 < args.length) {
					i++;
				}
			}
			continue;
		}
		out.push(arg);
	}
	return out;
}

function assertWorkerNodeOptionsAllowed(rawNodeOptions: unknown): void {
	if (rawNodeOptions === undefined || rawNodeOptions === null) return;
	const tokens = splitNodeOptions(String(rawNodeOptions));
	for (const token of tokens) {
		if (isBlockedWorkerNodeArg(token)) {
			throw new PignullEgressBlockedError(
				"worker_threads.Worker",
				"<worker>",
				`blocked NODE_OPTIONS flag "${token}" in worker environment`,
			);
		}
	}
}

function syncParentEnvKey(target: NodeJS.Dict<string>, key: string): void {
	for (const existingKey of Object.keys(target)) {
		if (existingKey.toUpperCase() === key) {
			delete target[existingKey];
		}
	}
	if (process.env[key] !== undefined) {
		target[key] = process.env[key];
	}
}

function enforceWorkerEnvPolicy(
	rawEnv: workerThreads.WorkerOptions["env"],
	allowUnguardedWorkers: boolean,
): workerThreads.WorkerOptions["env"] {
	if (rawEnv === workerThreads.SHARE_ENV) {
		if (!allowUnguardedWorkers) {
			for (const key of Object.keys(process.env)) {
				if (key.toUpperCase() === "NODE_OPTIONS") {
					assertWorkerNodeOptionsAllowed(process.env[key]);
				}
			}
		}
		return rawEnv;
	}
	if (rawEnv !== undefined && (typeof rawEnv !== "object" || rawEnv === null)) {
		return rawEnv;
	}
	const patchedEnv: NodeJS.Dict<string> = rawEnv === undefined ? { ...process.env } : { ...rawEnv };
	if (!allowUnguardedWorkers) {
		for (const key of Object.keys(patchedEnv)) {
			if (key.toUpperCase() === "NODE_OPTIONS") {
				assertWorkerNodeOptionsAllowed(patchedEnv[key]);
				delete patchedEnv[key];
			}
		}
	}
	for (const key of WORKER_POLICY_ENV_KEYS) {
		syncParentEnvKey(patchedEnv, key);
	}
	return patchedEnv;
}

function packagedCodemodeWorker(filename: unknown, options: workerThreads.WorkerOptions): URL | undefined {
	if (typeof PIGNULL_CODEMODE_WORKER_DIGEST === "undefined" || !(filename instanceof URL)) return undefined;
	if (!Object.hasOwn(options, "workerData") || Object.keys(options).some((key) => key !== "workerData")) return undefined;
	const href = filename.href;
	if (createHash("sha256").update(href).digest("hex") !== PIGNULL_CODEMODE_WORKER_DIGEST) return undefined;
	// Pass the exact value checked above. A caller-owned URL is mutable.
	return new URL(href);
}

function resolveFirewallPreloadUrl(): string | undefined {
	try {
		const selfPath = fileURLToPath(import.meta.url);
		const candidates = [
			selfPath.endsWith("egress-firewall.js") ? selfPath : undefined,
			path.resolve(path.dirname(selfPath), "../security/egress-firewall.js"),
			path.resolve(path.dirname(selfPath), "./egress-firewall.js"),
			path.resolve(path.dirname(selfPath), "../../dist/security/egress-firewall.js"),
			selfPath.endsWith("egress-firewall.ts") ? selfPath : undefined,
		];
		for (const candidate of candidates) {
			if (candidate && fs.existsSync(candidate)) {
				return pathToFileURL(candidate).href;
			}
		}
	} catch {
		// Ignore resolution failures in non-file runtimes
	}
	return undefined;
}

function patchDnsObject(target: Record<string, unknown>, prefix: string): void {
	for (const fnName of DNS_RESOLVE_METHODS) {
		const orig = target[fnName];
		if (typeof orig !== "function") continue;
		target[fnName] = function guardedDnsMethod(this: unknown, ...args: unknown[]) {
			if (typeof args[0] === "string") assertHostAllowed(`${prefix}.${fnName}`, args[0]);
			return (orig as (...a: unknown[]) => unknown).apply(this, args);
		};
	}
}

export function installEgressFirewall(): void {
	if (installed) return;
	installed = true;

	// 1. Guard globalThis.fetch via getter/setter so undici.install() re-assignment stays wrapped!
	if (typeof globalThis.fetch === "function") {
		let currentFetch = wrapFetch(globalThis.fetch);
		try {
			Object.defineProperty(globalThis, "fetch", {
				configurable: true,
				enumerable: true,
				get() {
					return currentFetch;
				},
				set(next: typeof globalThis.fetch) {
					currentFetch = typeof next === "function" ? wrapFetch(next) : next;
				},
			});
		} catch {
			// Ignore if fetch is non-configurable in an embedded runtime
		}
	}

	// 1b. Guard globalThis.WebSocket via getter/setter
	if (typeof globalThis.WebSocket === "function") {
		let currentWs = wrapWebSocket(globalThis.WebSocket);
		try {
			Object.defineProperty(globalThis, "WebSocket", {
				configurable: true,
				enumerable: true,
				get() {
					return currentWs;
				},
				set(next: typeof globalThis.WebSocket) {
					currentWs = typeof next === "function" ? wrapWebSocket(next) : next;
				},
			});
		} catch {
			// Ignore if WebSocket is non-configurable
		}
	}

	// 2. Guard http & https request/get
	for (const [label, mod] of [
		["http", http],
		["https", https],
	] as const) {
		const origReq = mod.request.bind(mod);
		(mod as unknown as { request: (...args: unknown[]) => unknown }).request = function guardedRequest(
			...args: unknown[]
		) {
			assertHostAllowed(`${label}.request`, extractHostFromHttpArg(args[0]));
			return (origReq as (...a: unknown[]) => unknown)(...args);
		};
		const origGet = mod.get.bind(mod);
		(mod as unknown as { get: (...args: unknown[]) => unknown }).get = function guardedGet(...args: unknown[]) {
			assertHostAllowed(`${label}.get`, extractHostFromHttpArg(args[0]));
			return (origGet as (...a: unknown[]) => unknown)(...args);
		};
	}

	// 3. Guard http2.connect
	const origH2Connect = http2.connect.bind(http2);
	(http2 as unknown as { connect: (...args: unknown[]) => unknown }).connect = function guardedH2Connect(
		...args: unknown[]
	) {
		assertUrlAllowed("http2.connect", args[0]);
		return (origH2Connect as (...a: unknown[]) => unknown)(...args);
	};

	// 4. Guard net.Socket.prototype.connect (including string port & custom/default opts.lookup!)
	const origNetConnect = net.Socket.prototype.connect;
	net.Socket.prototype.connect = function guardedNetConnect(
		this: net.Socket,
		...args: unknown[]
	): net.Socket {
		const first = args[0];
		let host: string | undefined;
		if (Array.isArray(first) && first[0] && typeof first[0] === "object") {
			const opts = first[0] as { host?: string; hostname?: string; lookup?: LookupFn };
			host = opts.host ?? opts.hostname;
			if (typeof opts.lookup === "function") {
				const cloned = [...first];
				for (const sym of Object.getOwnPropertySymbols(first)) {
					(cloned as unknown as Record<symbol, unknown>)[sym] = (first as unknown as Record<symbol, unknown>)[sym];
				}
				cloned[0] = { ...opts, lookup: wrapCustomLookup("net.connect.lookup", opts.lookup) };
				args[0] = cloned;
			}
		} else if (first && typeof first === "object") {
			const opts = first as { host?: string; hostname?: string; lookup?: LookupFn };
			host = opts.host ?? opts.hostname;
			if (typeof opts.lookup === "function") {
				args[0] = { ...opts, lookup: wrapCustomLookup("net.connect.lookup", opts.lookup) };
			}
		} else if ((typeof first === "number" || typeof first === "string") && typeof args[1] === "string") {
			host = args[1];
		}
		assertHostAllowed("net.connect", host);
		return (origNetConnect as (...a: unknown[]) => net.Socket).apply(this, args);
	};

	// 5. Guard tls.connect (including string port & custom/default opts.lookup!)
	const origTlsConnect = tls.connect.bind(tls);
	(tls as unknown as { connect: (...args: unknown[]) => unknown }).connect = function guardedTlsConnect(
		...args: unknown[]
	) {
		const first = args[0];
		let host: string | undefined;
		const inspectTlsOpts = (idx: number): void => {
			const candidate = args[idx];
			if (!candidate || typeof candidate !== "object") return;
			const opts = candidate as { servername?: string; host?: string; lookup?: LookupFn };
			if (opts.host) assertHostAllowed("tls.connect", opts.host);
			if (opts.servername) assertHostAllowed("tls.connect", opts.servername);
			if (!host) host = opts.servername ?? opts.host;
			if (typeof opts.lookup === "function") {
				args[idx] = { ...opts, lookup: wrapCustomLookup("tls.connect.lookup", opts.lookup) };
			}
		};
		if (first && typeof first === "object") {
			inspectTlsOpts(0);
		} else if (typeof first === "number" || typeof first === "string") {
			if (typeof args[1] === "string") {
				host = args[1];
				inspectTlsOpts(2);
			} else if (args[1] && typeof args[1] === "object") {
				inspectTlsOpts(1);
			}
		}
		assertHostAllowed("tls.connect", host);
		return (origTlsConnect as (...a: unknown[]) => unknown)(...args);
	};

	// 6. Guard dgram.Socket.prototype.send, connect, dgram.createSocket, and dgram.Socket constructor
	const origDgramSend = dgram.Socket.prototype.send;
	dgram.Socket.prototype.send = function guardedDgramSend(this: dgram.Socket, ...args: unknown[]): void {
		for (const a of args) {
			if (typeof a === "string" && !a.includes(" ") && (a.includes(".") || a.includes(":"))) {
				assertHostAllowed("dgram.send", a);
			}
		}
		(origDgramSend as (...a: unknown[]) => void).apply(this, args);
	};

	const origDgramConnect = dgram.Socket.prototype.connect;
	dgram.Socket.prototype.connect = function guardedDgramConnect(this: dgram.Socket, ...args: unknown[]): void {
		if (typeof args[1] === "string") {
			assertHostAllowed("dgram.connect", args[1]);
		}
		(origDgramConnect as (...a: unknown[]) => void).apply(this, args);
	};

	const wrapDgramOptions = (arg: unknown): unknown => {
		if (arg && typeof arg === "object" && typeof (arg as { lookup?: LookupFn }).lookup === "function") {
			const opts = arg as { lookup: LookupFn };
			return { ...opts, lookup: wrapCustomLookup("dgram.lookup", opts.lookup) };
		}
		return arg;
	};

	const origCreateSocket = dgram.createSocket.bind(dgram);
	(dgram as unknown as { createSocket: (...args: unknown[]) => unknown }).createSocket = function guardedCreateSocket(
		...args: unknown[]
	) {
		if (args.length > 0) args[0] = wrapDgramOptions(args[0]);
		return (origCreateSocket as (...a: unknown[]) => unknown)(...args);
	};

	const OrigDgramSocket = dgram.Socket;
	(dgram as unknown as { Socket: typeof dgram.Socket }).Socket = new Proxy(OrigDgramSocket, {
		construct(target, argArray, newTarget) {
			const patchedArgs = [...argArray];
			if (patchedArgs.length > 0) patchedArgs[0] = wrapDgramOptions(patchedArgs[0]);
			return Reflect.construct(target, patchedArgs, newTarget);
		},
	});

	// 7. Guard dns.lookup, dns.lookupService, dns.resolve*, dns.Resolver.prototype, dns.promises.* & dns.promises.Resolver.prototype
	const origDnsLookup = dns.lookup.bind(dns) as unknown as LookupFn;
	const guardedDnsLookup = wrapCustomLookup("dns.lookup", origDnsLookup);
	(dns as unknown as { lookup: LookupFn }).lookup = guardedDnsLookup;
	const origDnsLookupService = dns.lookupService.bind(dns);
	(dns as unknown as { lookupService: (...args: unknown[]) => unknown }).lookupService =
		function guardedDnsLookupService(...args: unknown[]) {
			if (typeof args[0] === "string") assertHostAllowed("dns.lookupService", args[0]);
			return (origDnsLookupService as (...a: unknown[]) => unknown)(...args);
		};
	patchDnsObject(dns as unknown as Record<string, unknown>, "dns");
	if (dns.Resolver?.prototype) {
		patchDnsObject(dns.Resolver.prototype as unknown as Record<string, unknown>, "dns.Resolver");
	}
	if (dns.promises) {
		const origPLookup = dns.promises.lookup.bind(dns.promises);
		(dns.promises as unknown as { lookup: (...args: unknown[]) => unknown }).lookup = function guardedDnsPLookup(
			...args: unknown[]
		) {
			const hostname = typeof args[0] === "string" ? args[0] : undefined;
			if (hostname) assertHostAllowed("dns.promises.lookup", hostname);
			const promise = (origPLookup as (...a: unknown[]) => Promise<unknown>)(...args);
			return promise.then((result) => {
				validateResolvedLookupResult("dns.promises.lookup", hostname, result);
				return result;
			});
		};
		const origPLookupService = dns.promises.lookupService.bind(dns.promises);
		(dns.promises as unknown as { lookupService: (...args: unknown[]) => unknown }).lookupService =
			function guardedDnsPLookupService(...args: unknown[]) {
				if (typeof args[0] === "string") assertHostAllowed("dns.promises.lookupService", args[0]);
				return (origPLookupService as (...a: unknown[]) => unknown)(...args);
			};
		patchDnsObject(dns.promises as unknown as Record<string, unknown>, "dns.promises");
		if (dns.promises.Resolver?.prototype) {
			patchDnsObject(dns.promises.Resolver.prototype as unknown as Record<string, unknown>, "dns.promises.Resolver");
		}
	}

	// 8. Guard worker_threads.Worker so worker isolates cannot bypass the egress firewall
	const OrigWorker = workerThreads.Worker;
	(workerThreads as unknown as { Worker: typeof workerThreads.Worker }).Worker = new Proxy(OrigWorker, {
		construct(target, argArray, newTarget) {
			const rawFilename = argArray[0];
			const filename = rawFilename instanceof URL ? new URL(rawFilename.href) : rawFilename;
			const rawOpts =
				argArray[1] && typeof argArray[1] === "object" ? (argArray[1] as workerThreads.WorkerOptions) : undefined;
			// Snapshot caller options ONCE onto a plain object to prevent getter TOCTOU (e.g. { get env() { ... } }).
			const clonedOpts: workerThreads.WorkerOptions = rawOpts ? { ...rawOpts } : {};
			const hasOwnEval = Object.hasOwn(clonedOpts, "eval");
			const rawEval = clonedOpts.eval;
			const rawEnv = clonedOpts.env;
			const rawExecArgv = clonedOpts.execArgv;
			const isEval = Boolean(rawEval);
			const allowUnguardedWorkers = process.env.PIGNULL_ALLOW_UNGUARDED_WORKERS === "1";

			if (isEval && process.env.PIGNULL_ALLOW_EVAL_WORKERS !== "1") {
				throw new PignullEgressBlockedError(
					"worker_threads.Worker",
					"<eval>",
					"eval workers are blocked by pignull egress firewall",
				);
			}
			const codemode = packagedCodemodeWorker(filename, clonedOpts);
			if (codemode) {
				const preload = new URL("./codemode-preload.js", import.meta.url);
				if (!fs.existsSync(preload)) {
					throw new PignullEgressBlockedError("worker_threads.Worker", "<codemode>", "worker preload missing");
				}
				const codemodeEnv = enforceWorkerEnvPolicy(undefined, allowUnguardedWorkers);
				return Reflect.construct(
					target,
					[codemode, { workerData: clonedOpts.workerData, env: codemodeEnv, execArgv: [`--import=${preload.href}`] }],
					newTarget,
				);
			}
			if (isDataUrlWorkerTarget(filename) && process.env.PIGNULL_ALLOW_EVAL_WORKERS !== "1") {
				throw new PignullEgressBlockedError(
					"worker_threads.Worker",
					"<worker>",
					"data: URL workers are blocked by pignull egress firewall",
				);
			}
			const enforcedEnv = enforceWorkerEnvPolicy(rawEnv, allowUnguardedWorkers);
			const preloadUrl = resolveFirewallPreloadUrl();
			if (!preloadUrl) {
				if (!allowUnguardedWorkers) {
					throw new PignullEgressBlockedError(
						"worker_threads.Worker",
						"<worker>",
						"cannot inject egress firewall preload into worker thread",
					);
				}
				const unguardedOpts: workerThreads.WorkerOptions = { ...clonedOpts, env: enforcedEnv };
				if (hasOwnEval) {
					unguardedOpts.eval = isEval;
				}
				if (rawExecArgv !== undefined) {
					unguardedOpts.execArgv = Array.isArray(rawExecArgv) ? Array.from(rawExecArgv) : rawExecArgv;
				}
				return Reflect.construct(target, [filename, unguardedOpts], newTarget);
			}
			const existingExecArgv = Array.isArray(rawExecArgv)
				? Array.from(rawExecArgv)
				: rawExecArgv === undefined
					? allowUnguardedWorkers
						? [...process.execArgv]
						: stripBlockedInheritedExecArgv(process.execArgv, preloadUrl)
					: rawExecArgv;
			if (!allowUnguardedWorkers && Array.isArray(rawExecArgv) && Array.isArray(existingExecArgv)) {
				const blockedFlag = findBlockedWorkerFlag(existingExecArgv, preloadUrl);
				if (blockedFlag) {
					throw new PignullEgressBlockedError(
						"worker_threads.Worker",
						"<worker>",
						`blocked execArgv flag "${blockedFlag}" in worker options`,
					);
				}
			}
			if (Array.isArray(existingExecArgv)) {
				const importFlag = `--import=${preloadUrl}`;
				const dashDashIdx = existingExecArgv.indexOf("--");
				const effectiveExecArgv = dashDashIdx === -1 ? existingExecArgv : existingExecArgv.slice(0, dashDashIdx);
				const hasTrustedImport =
					effectiveExecArgv.includes(importFlag) ||
					effectiveExecArgv.some((arg, idx) => arg === "--import" && effectiveExecArgv[idx + 1] === preloadUrl);
				if (!hasTrustedImport) {
					existingExecArgv.unshift(importFlag);
				}
			}
			const patchedOpts: workerThreads.WorkerOptions = {
				...clonedOpts,
				env: enforcedEnv,
				execArgv: existingExecArgv,
			};
			if (hasOwnEval) {
				patchedOpts.eval = isEval;
			}
			const patchedArgs = [filename, patchedOpts];
			return Reflect.construct(target, patchedArgs, newTarget);
		},
	});

	// Propagate patched exports to ESM named imports across all built-in modules
	try {
		moduleApi.syncBuiltinESMExports();
	} catch {
		// Ignore in environments without syncBuiltinESMExports
	}
}

// Self-install immediately on module evaluation to eliminate ESM import-hoisting races.
installEgressFirewall();
