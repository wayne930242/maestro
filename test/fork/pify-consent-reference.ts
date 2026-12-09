// Reference copy of @pify/memory 0.14.1 src/consent.ts (MIT, Pify
// maintainers, https://github.com/pifydev/memory): the functions a Pi child
// runs to decide whether to load a project's memory. Logic unchanged; only
// the formatting follows this repository. Maestro mirrors the lookup in
// maestro/adapters/pi/project-memory-consent.ts and the tests compare the two.
/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening -- A third-party reference kept as written upstream, so the comparison tests its real behavior. */

export type ConsentVerdict = "allow" | "refuse" | "ask";

export interface ConsentInput {
	projectTrusted: boolean;
	remembered: boolean | undefined;
	hasUI: boolean;
	envOverride?: boolean;
}

export function envConsent(
	env: Record<string, string | undefined>,
): boolean | undefined {
	const raw = env.PIFY_TRUST_PROJECT?.trim().toLowerCase();
	if (raw === undefined || raw === "") return undefined;
	if (raw === "1" || raw === "true" || raw === "yes") return true;
	if (raw === "0" || raw === "false" || raw === "no") return false;
	return undefined;
}

export function decideConsent(input: ConsentInput): ConsentVerdict {
	if (!input.projectTrusted) return "refuse";
	if (input.envOverride !== undefined)
		return input.envOverride ? "allow" : "refuse";
	if (input.remembered === true) return "allow";
	if (input.remembered === false) return "refuse";
	if (!input.hasUI) return "refuse";
	return "ask";
}

export type ConsentFile = Record<string, Record<string, boolean>>;

export function readConsent(
	file: ConsentFile,
	cwd: string,
	scope: string,
): boolean | undefined {
	const entry = file[normalizeCwd(cwd)];
	if (!entry) return undefined;
	const value = entry[scope];
	return typeof value === "boolean" ? value : undefined;
}

export function parseConsent(raw: string | null): ConsentFile {
	if (!raw) return {};
	try {
		const data = JSON.parse(raw) as unknown;
		if (!data || typeof data !== "object" || Array.isArray(data)) return {};
		const out: ConsentFile = {};
		for (const [cwd, scopes] of Object.entries(
			data as Record<string, unknown>,
		)) {
			if (!scopes || typeof scopes !== "object" || Array.isArray(scopes))
				continue;
			const entry: Record<string, boolean> = {};
			for (const [scope, value] of Object.entries(
				scopes as Record<string, unknown>,
			)) {
				if (typeof value === "boolean") entry[scope] = value;
			}
			if (Object.keys(entry).length > 0) out[cwd] = entry;
		}
		return out;
	} catch {
		return {};
	}
}

function normalizeCwd(cwd: string): string {
	return cwd.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}
