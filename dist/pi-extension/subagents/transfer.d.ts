import type { ExtensionAPI, ExtensionContext, SessionShutdownEvent, SessionStartEvent } from "@earendil-works/pi-coding-agent";
import { type TrackedRun } from "../../maestro/core/tracked-runs.ts";
import type { Task } from "../../maestro/core/types.ts";
import type { RunningSubagent, SubagentRuntime } from "./state.ts";
interface Identity {
    id: string;
    file: string;
}
interface Attempt {
    id: string;
    from: Identity;
    runs: TrackedRun[];
}
interface Receipt extends Attempt {
    to: Identity;
}
type Stage = {
    kind: "prepared" | "aborting";
} | {
    kind: "detached";
    target?: string;
} | {
    kind: "bound" | "verified" | "claimed";
    to: Identity;
};
interface Offer extends Attempt {
    stage: Stage;
    /** Cleared only by a verified source reload, not a session switch. */
    sourceLoad?: symbol;
    remaining: Map<string, RunningSubagent>;
    /** One terminal event per supervised run. A thrown send remains here. */
    outbox: Map<string, (api?: ExtensionAPI) => void>;
    flushing: boolean;
}
export interface TransferState {
    /** Task objects outlive fallback attempts, but not run retirement. */
    controllers: WeakMap<Task, Identity>;
    used: Set<string>;
    calls: number;
    pending?: Offer;
    active?: Receipt;
    aborted?: Attempt;
}
/** One registration per Pi load. Never use a session name, header or copied transcript as a grant. */
export declare function registerTransfer(pi: ExtensionAPI, runtime: SubagentRuntime, parent: boolean, pause: () => void, resume: (ctx: ExtensionContext) => void): {
    onSpawned(task: Task): void;
    enter(ctx?: ExtensionContext): () => void;
    start(ctx: ExtensionContext): boolean;
    ready(event: SessionStartEvent, ctx: ExtensionContext): void;
    shutdown(event: SessionShutdownEvent, ctx: ExtensionContext): void;
    quit(): void;
};
export {};
//# sourceMappingURL=transfer.d.ts.map