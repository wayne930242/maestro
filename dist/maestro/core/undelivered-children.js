import { projectTrackedRuns } from "./tracked-runs.js";
/**
 * The process-local slot that holds this process's running-subagent registry.
 * The subagents extension owns and writes it; the child protocol extension
 * only reads it, so both agree on one key without importing each other.
 */
export const SUBAGENT_RUNTIME_KEY = Symbol.for("pi-subagents/runtime");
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
//# sourceMappingURL=undelivered-children.js.map