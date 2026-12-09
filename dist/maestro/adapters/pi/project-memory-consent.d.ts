/**
 * @pify/memory's switch for loading a project's own memory file. Its
 * `decideConsent` ranks it above the remembered verdict and below Pi's own
 * project-trust refusal, so it can refuse a project or allow one Pi trusts,
 * never widen Pi's refusal.
 */
export declare const PIFY_TRUST_PROJECT_ENV = "PIFY_TRUST_PROJECT";
/** Where @pify packages record per-project answers, in Pi's agent directory. */
export declare const PIFY_CONSENT_FILE = "pify-project-consent.json";
/**
 * True only when the consent file's text records `memory: true` for `cwd`,
 * as @pify/memory's `readConsent(parseConsent(raw), cwd, "memory")` reads it.
 * A missing, corrupt or negative record is false.
 */
export declare function rememberedMemoryConsent(raw: string | null, cwd: string): boolean;
/** Whether the user approved loading the memory of the project at `cwd`. */
export declare function projectMemoryConsented(agentDir: string, cwd: string): boolean;
/**
 * The agent directory a Pi child reads, given the `PI_CODING_AGENT_DIR` its
 * launch exports: Pi's `getAgentDir`, which expands a leading `~`.
 */
export declare function childAgentDir(exported: string | undefined): string;
/**
 * Nobody watches a child to answer @pify/memory's consent dialog, which would
 * block its startup. Always set, from the child's agent directory and cwd, so
 * the child loads a project memory the user approved and refuses every other
 * one without asking; a value left in the pane's shell never decides.
 */
export declare function projectMemoryTrustAssignment(agentDir: string, cwd: string): string;
//# sourceMappingURL=project-memory-consent.d.ts.map