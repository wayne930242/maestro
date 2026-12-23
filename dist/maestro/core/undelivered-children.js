import { isRecord, isString } from "./config/type-guards.js";
import { projectTrackedRuns } from "./tracked-runs.js";
/**
 * The process-local slot that holds this process's running-subagent registry.
 * The subagents extension owns and writes it; the child protocol extension
 * reads it, and drops from `sentRuns` what it no longer waits for, so both
 * agree on one key without importing each other.
 */
export const SUBAGENT_RUNTIME_KEY = Symbol.for("pi-subagents/runtime");
/** Custom messages that bring a session new material from its own subagents. */
export const CHILD_DELIVERIES = new Set([
    "subagent_result",
    "subagent_ping",
]);
function readRuntimeSlot() {
    // SAFETY: `globalThis` has no index signature for this symbol key; the
    // subagents extension is its only writer and stores a `runningSubagents` map.
    const global = globalThis;
    return global[SUBAGENT_RUNTIME_KEY];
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
export function countUndeliveredChildren(slot = readRuntimeSlot()) {
    return projectTrackedRuns(slot?.runningSubagents).runs.filter((run) => !run.persistent && run.delivery === "pending").length;
}
/** Whether {@link countUndeliveredChildren} counts any. */
export function hasUndeliveredChildren(slot = readRuntimeSlot()) {
    return countUndeliveredChildren(slot) > 0;
}
/**
 * The ended runs whose result or help request was sent to this session but is
 * not in its branch yet, so the model has not read it. Pi queues what arrives
 * during a turn and by default hands over one message per turn: a second result
 * waits behind the one the model answers. The branch tells, not Pi's events,
 * because a message stored without a turn raises none.
 */
export function unreadRuns(branch, slot = readRuntimeSlot()) {
    const unread = new Set(slot?.sentRuns);
    for (const { type, customType, details } of branch) {
        if (type !== "custom_message" || !isRecord(details))
            continue;
        if (CHILD_DELIVERIES.has(customType ?? "") && isString(details.id))
            unread.delete(details.id);
    }
    return [...unread];
}
/**
 * Forgets the sent runs in `branch`, which the session has read, so they stay
 * read when it moves to another branch. Without a branch, forgets them all.
 */
export function forgetSentRuns(branch, slot = readRuntimeSlot()) {
    if (!slot?.sentRuns)
        return;
    slot.sentRuns = new Set(branch ? unreadRuns(branch, slot) : []);
}
//# sourceMappingURL=undelivered-children.js.map