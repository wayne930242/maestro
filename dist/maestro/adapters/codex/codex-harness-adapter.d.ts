import type { HarnessAdapter, ResumeOptions, SpawnOptions } from "../../core/harness-adapter.ts";
import type { AgentHandle, AgentState, CompletionEvidence, SubagentLifecycle } from "../../core/types.ts";
import type { SurfaceProvider } from "../../core/surface-provider.ts";
import type { SupervisionCoordinator } from "../../core/supervision.ts";
import { type ResolvedRuntimePlan } from "../../core/routing.ts";
import type { AcceptSpec } from "../../core/accept.ts";
import type { PiLaunchOperations } from "../pi/launch-operations.ts";
/** The adapter's live child: the Pi run record's shape plus Codex's own facts. */
export interface CodexRunningChild {
    harness: "codex";
    launchFailure?: string;
    id: string;
    name: string;
    task: string;
    agent?: string;
    surface: string;
    ownsSurface: boolean;
    startTime: number;
    /** The run file: what the parent records, delivers and resumes as the session. */
    sessionFile: string;
    launchScriptFile: string;
    /** Codex writes no Pi activity file; the path stays absent on disk. */
    activityFile: string;
    interactive: boolean;
    runtimePlan: ResolvedRuntimePlan | undefined;
    cwd: string;
    /** The parent re-runs it after the run; the child runs no check itself. */
    accept?: AcceptSpec;
    lifecycle: SubagentLifecycle;
    /** Codex's session id, once its events named it. */
    codexSessionId?: string;
}
export interface CodexSpawnOptions extends SpawnOptions {
    resolvedLaunch?: {
        runtimePlan: ResolvedRuntimePlan;
        agent?: string;
        cwd?: string;
        roleCwd?: string;
        tools?: string;
    };
    launchIdentity?: {
        id?: string;
    };
}
export interface CodexHarnessAdapterOptions {
    surface: SurfaceProvider;
    operations: Pick<PiLaunchOperations, "createPane" | "waitForShellReady" | "runScript" | "closePane" | "nativeExecution">;
    parent: {
        cwd: string;
        invocationCwd?: string;
        /** Where a role's relative cwd resolves, as for a Pi child. */
        agentDir?: string;
        sessionId: string;
        sessionDir: string;
    };
    supervision: SupervisionCoordinator;
    /** The Codex executable; tests point it at a fixture. Default: `codex`. */
    command?: string;
    onObservation?(child: CodexRunningChild, kind: "pane" | "tick" | "completion" | "state" | "interrupt"): void;
}
export declare class CodexHarnessAdapter implements HarnessAdapter {
    readonly name = "codex";
    private readonly options;
    private readonly children;
    private readonly evidence;
    private readonly waits;
    constructor(options: CodexHarnessAdapterOptions);
    isAvailable(): boolean;
    spawn(opts: CodexSpawnOptions): Promise<AgentHandle>;
    /**
     * As a Pi launch: the request's cwd against the parent's invocation cwd,
     * else the role's cwd against the agent dir, else the parent's cwd.
     */
    private childCwd;
    resume(opts: ResumeOptions): Promise<AgentHandle>;
    private refuseUnsupported;
    private launch;
    /**
     * The pane's launch line. The prompt arrives on stdin (`-`), events go to a
     * file, and after codex exits the line records its exit code, then writes
     * the completion sidecar and prints the sentinel.
     */
    private command;
    private track;
    /** The run session's view of the live child. */
    getRunningChild(handle: AgentHandle): CodexRunningChild;
    getState(handle: AgentHandle): Promise<AgentState>;
    /** `codex exec` runs one turn to its end; only a cancel stops it early. */
    interrupt(handle: AgentHandle): Promise<void>;
    /** Closing the pane ends codex; resolves only once the pane is gone. */
    kill(handle: AgentHandle): Promise<void>;
    confirmTerminated(handle: AgentHandle): Promise<boolean>;
    /** `codex exec` reads its whole prompt before it starts: no steer reaches it. */
    sendInput(handle: AgentHandle, _text: string): Promise<void>;
    readOutput(handle: AgentHandle, lines?: number): Promise<string>;
    exitCode(handle: AgentHandle): number | undefined;
    awaitCompletion(handle: AgentHandle, signal: AbortSignal): Promise<CompletionEvidence>;
    private watch;
    /** The Codex session id from the events, kept in the run file for resume. */
    private learn;
    /** The run file's mtime follows the events, so idle checks see Codex work. */
    private markProgress;
    private collect;
}
//# sourceMappingURL=codex-harness-adapter.d.ts.map