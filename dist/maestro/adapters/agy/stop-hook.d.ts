#!/usr/bin/env node
export interface AgyHookDeps {
    /** Best-effort Herdr state report; failures never block agy. */
    reportState?(pane: string, state: "idle"): void;
}
/**
 * Handle one hook invocation; returns the JSON agy reads from stdout. `{}`
 * lets agy stop as it would have: the hook never keeps it going.
 */
export declare function runAgyHook(input: string, env: NodeJS.ProcessEnv, deps?: AgyHookDeps): string;
//# sourceMappingURL=stop-hook.d.ts.map