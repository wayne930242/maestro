import { type TrackedRunRow } from "./tracked-runs.ts";
/**
 * The process-local slot that holds this process's running-subagent registry.
 * The subagents extension owns and writes it; the child protocol extension
 * reads it, and drops from `sentRuns` what it no longer waits for, so both
 * agree on one key without importing each other.
 */
export declare const SUBAGENT_RUNTIME_KEY: unique symbol;
interface RuntimeSlot {
    runningSubagents?: ReadonlyMap<string, TrackedRunRow>;
    /** Ended runs whose result or help request was sent to this session. */
    sentRuns?: Set<string>;
}
/** Custom messages that bring a session new material from its own subagents. */
export declare const CHILD_DELIVERIES: ReadonlySet<string>;
/** The fields of a session entry that tell which run it reports. */
interface DeliveryEntry {
    type: string;
    customType?: string;
    details?: unknown;
}
/**
 * How many ordinary children this process launched whose result, help request,
 * or cancellation has not yet been delivered to it.
 *
 * Ordinary completion removes a row just before it sends the result steer, so
 * a row that is still present has not been delivered. A suppressed row will
 * never be delivered and does not count. Persistent specialists stay in the
 * registry by design until they are stopped, so they never count. It reads
 * the same projection the `pi-herdr-agents:runs:v1` probe answers.
 */
export declare function countUndeliveredChildren(slot?: RuntimeSlot | undefined): number;
/** Whether {@link countUndeliveredChildren} counts any. */
export declare function hasUndeliveredChildren(slot?: RuntimeSlot | undefined): boolean;
/**
 * The ended runs whose result or help request was sent to this session but is
 * not in its branch yet, so the model has not read it. Pi queues what arrives
 * during a turn and by default hands over one message per turn: a second result
 * waits behind the one the model answers. The branch tells, not Pi's events,
 * because a message stored without a turn raises none.
 */
export declare function unreadRuns(branch: readonly DeliveryEntry[], slot?: RuntimeSlot | undefined): string[];
/**
 * Forgets the sent runs in `branch`, which the session has read, so they stay
 * read when it moves to another branch. Without a branch, forgets them all.
 */
export declare function forgetSentRuns(branch?: readonly DeliveryEntry[], slot?: RuntimeSlot | undefined): void;
export {};
//# sourceMappingURL=undelivered-children.d.ts.map