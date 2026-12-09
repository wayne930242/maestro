import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isRecord, type JsonValue } from "../../core/config/type-guards.ts";

/**
 * The @pify suite's switch for project-supplied files, read by every @pify
 * consent kind (memory, and agent definitions in @pify/subagent and
 * @pify/swarm). `decideConsent` ranks a set value above the remembered
 * verdict and below Pi's own project-trust refusal; an empty value counts
 * as unset.
 */
export const PIFY_TRUST_PROJECT_ENV = "PIFY_TRUST_PROJECT";

/** Where @pify packages record per-project answers, in Pi's agent directory. */
export const PIFY_CONSENT_FILE = "pify-project-consent.json";

/** Mirrors @pify/memory's private `normalizeCwd` (src/consent.ts, 0.14.1). */
function normalizeConsentCwd(cwd: string): string {
	return cwd.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * True only when the consent file's text records `memory: true` for `cwd`,
 * as @pify/memory's `readConsent(parseConsent(raw), cwd, "memory")` reads it.
 * A missing, corrupt or negative record is false.
 */
export function rememberedMemoryConsent(
	raw: string | null,
	cwd: string,
): boolean {
	if (!raw) return false;
	let data: JsonValue;
	try {
		data = JSON.parse(raw);
	} catch {
		return false;
	}
	const key = normalizeConsentCwd(cwd);
	if (!isRecord(data) || !Object.hasOwn(data, key)) return false;
	const entry = data[key];
	return isRecord(entry) && entry.memory === true;
}

/** Pi's `ctx.cwd` is `process.cwd()` after the launch `cd`: the physical path. */
function physicalCwd(cwd: string): string {
	try {
		return realpathSync.native(cwd);
	} catch {
		return resolve(cwd);
	}
}

/** Whether the user approved loading the memory of the project at `cwd`. */
export function projectMemoryConsented(agentDir: string, cwd: string): boolean {
	let raw: string | null;
	try {
		raw = readFileSync(join(agentDir, PIFY_CONSENT_FILE), "utf8");
	} catch {
		raw = null;
	}
	return rememberedMemoryConsent(raw, physicalCwd(cwd));
}

/**
 * The agent directory a Pi child reads, given the `PI_CODING_AGENT_DIR` its
 * launch exports: Pi's `getAgentDir`, which expands a leading `~`.
 */
export function childAgentDir(exported: string | undefined): string {
	if (!exported) return join(homedir(), ".pi", "agent");
	if (exported === "~") return homedir();
	if (exported.startsWith("~/")) return join(homedir(), exported.slice(2));
	return exported;
}

/**
 * Nobody watches a child to answer @pify/memory's consent dialog, which would
 * block its startup. Always set, from the child's agent directory and cwd, so
 * a value left in the pane's shell never decides. Approved memory sets it
 * empty, leaving each consent kind to its own remembered verdict instead of
 * approving all of them; otherwise `0` refuses the memory without asking, and
 * with it every other @pify project file in that child.
 */
export function projectMemoryTrustAssignment(
	agentDir: string,
	cwd: string,
): string {
	return `${PIFY_TRUST_PROJECT_ENV}=${projectMemoryConsented(agentDir, cwd) ? "" : "0"}`;
}
