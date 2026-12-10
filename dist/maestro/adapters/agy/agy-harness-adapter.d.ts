import type { HarnessAdapter, ResumeOptions, SpawnOptions } from "../../core/harness-adapter.ts";
import type { AgentHandle, AgentState, CompletionEvidence, SubagentLifecycle } from "../../core/types.ts";
import type { SurfaceProvider } from "../../core/surface-provider.ts";
import type { SupervisionCoordinator } from "../../core/supervision.ts";
import { type ResolvedRuntimePlan } from "../../core/routing.ts";
import type { AcceptSpec } from "../../core/accept.ts";
import type { PiLaunchOperations } from "../pi/launch-operations.ts";
/** The adapter's live child: the Pi run record's shape plus agy's own facts. */
export interface AgyRunningChild {
    harness: "agy";
    requestedModelId: string;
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
    /** agy writes no Pi activity file; the path stays absent on disk. */
    activityFile: string;
    interactive: boolean;
    runtimePlan: ResolvedRuntimePlan | undefined;
    cwd: string;
    /** The parent re-runs it after the run; the child runs no check itself. */
    accept?: AcceptSpec;
    lifecycle: SubagentLifecycle;
    conversationId?: string;
    transcriptPath?: string;
    /** User inputs the transcript must show before a done turn is the last. */
    expectedUserInputs: number;
    /** The last line the parent typed; a pane block counts only after it. */
    lastSent?: string;
}
export interface AgySpawnOptions extends SpawnOptions {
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
export interface AgyHarnessAdapterOptions {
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
    /** Machine-wide slot directory for the parallelism cap. */
    slotDirectory: string;
    maxChildren?: number;
    /** The agy executable; tests point it at a fixture. Default: `agy`. */
    command?: string;
    onObservation?(child: AgyRunningChild, kind: "pane" | "tick" | "completion" | "state" | "interrupt"): void;
}
export declare class AgyHarnessAdapter implements HarnessAdapter {
    readonly name = "agy";
    private readonly options;
    private readonly children;
    private readonly slots;
    private readonly evidence;
    private readonly waits;
    constructor(options: AgyHarnessAdapterOptions);
    isAvailable(): boolean;
    spawn(opts: AgySpawnOptions): Promise<AgentHandle>;
    /**
     * As a Pi launch: the request's cwd against the parent's invocation cwd,
     * else the role's cwd against the agent dir, else the parent's cwd.
     */
    private childCwd;
    resume(opts: ResumeOptions): Promise<AgentHandle>;
    private refuseUnsupported;
    private launch;
    private command;
    private track;
    /** The run session's view of the live child. */
    getRunningChild(handle: AgentHandle): AgyRunningChild;
    /** Free the child's parallelism slot; idempotent. */
    releaseSlot(handle: Pick<AgentHandle, "id">): void;
    /** The slot's release alone, for a close that outlives the run. */
    slotReleaser(handle: Pick<AgentHandle, "id">): () => void;
    getState(handle: AgentHandle): Promise<AgentState>;
    /** Escape cancels agy's turn; the hook leaves the run open for a steer. */
    interrupt(handle: AgentHandle): Promise<void>;
    /** Closing the pane ends agy; resolves only once the pane is gone. */
    kill(handle: AgentHandle): Promise<void>;
    confirmTerminated(handle: AgentHandle): Promise<boolean>;
    /** A steer: Herdr types the text into agy's pane and presses Enter. */
    sendInput(handle: AgentHandle, text: string): Promise<void>;
    readOutput(handle: AgentHandle, lines?: number): Promise<string>;
    exitCode(handle: AgentHandle): number | undefined;
    awaitCompletion(handle: AgentHandle, signal: AbortSignal): Promise<CompletionEvidence>;
    private watch;
    /**
     * A done turn that came before a queued steer's turn is not the run's end.
     * True when the steer's turn started within the grace period; then the next
     * Stop is awaited instead.
     */
    private steerStarted;
    /**
     * Conversation facts from the hook's records, kept in the run file for
     * resume. The newer of the session-start and stop records names the run's
     * conversation: agy may start a new root conversation mid-run (a model
     * switch, /fork, a resume landing on a new id). A record that agy wrote
     * inside one of its own subagents (its root differs) never counts.
     */
    private learn;
    /** The stop that woke the parent belongs to one of agy's own subagents. */
    private subagentStop;
    /** The run file's mtime follows the transcript, so idle checks see agy work. */
    private markProgress;
    private collect;
}
//# sourceMappingURL=agy-harness-adapter.d.ts.map