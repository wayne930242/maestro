import { type ResolvedRuntimePlan } from "../../core/routing.ts";
export { writeJsonAtomic } from "../agy/protocol.ts";
/**
 * Set only on a `codex exec` that Maestro launched: the path of its run file.
 * Nothing reads it today; it marks the process as a Maestro child for hooks.
 */
export declare const CODEX_RUN_ENV = "MAESTRO_CODEX_RUN";
/** The run's own record: the path the parent treats as the child's session file. */
export type CodexRunFile = {
    version: 1;
    kind: "maestro-codex-run";
    id: string;
    name: string;
    cwd: string;
    /** Codex's own model name (the part after `codex/`). */
    model: string;
    /**
     * The launch's resolved thinking level and its source, as recorded; Codex
     * is not given it (its own config sets the effort). A resume reports it.
     */
    thinking: ResolvedRuntimePlan["thinking"];
    thinkingSource: ResolvedRuntimePlan["thinkingSource"];
    /** Codex's session (thread) id from the events; what a resume continues. */
    sessionId?: string;
};
/** `codex exec --json` stdout: one event per line. */
export declare const codexEventsFile: (runFile: string) => string;
/** `codex exec -o`: the last message of the agent. */
export declare const codexLastMessageFile: (runFile: string) => string;
/** codex exec's exit code, written by the launch line after it exits. */
export declare const codexExitCodeFile: (runFile: string) => string;
/** The completion sidecar Pi children also use; it wakes the parent. */
export declare const codexExitSidecarFile: (runFile: string) => string;
export declare function readCodexRunFile(path: string): CodexRunFile | undefined;
/** Whether a path names a codex run file rather than a Pi session. */
export declare function isCodexRunFile(path: string): boolean;
export interface CodexEvents {
    /** `thread.started.thread_id`: the id `codex exec resume` takes. */
    sessionId?: string;
    /** A `turn.completed` was seen. */
    completed: boolean;
    /** The failed turn's message, else the last top-level error event's. */
    failure?: string;
}
/**
 * Read `codex exec --json` events. An `item.completed` whose item is an
 * `error` is a warning (a deprecated setting), never the run's failure.
 */
export declare function readCodexEvents(path: string): CodexEvents;
/**
 * The task as the prompt `codex exec` reads on stdin: the role's
 * instructions, when it has any, then the task.
 */
export declare function buildCodexBrief(input: {
    name: string;
    id: string;
    task: string;
    instructions?: string;
}): string;
//# sourceMappingURL=protocol.d.ts.map