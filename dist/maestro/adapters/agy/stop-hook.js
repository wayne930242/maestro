#!/usr/bin/env node
// weihung fork: agy harness. The agy lifecycle hook Maestro ships and the host
// installs once in ~/.gemini/config/hooks.json, as a Stop handler and
// optionally a SessionStart handler (a flat entry: command directly on it):
//
//   "maestro-agy": {
//     "SessionStart": [{ "command": "node '<maestro>/dist/maestro/adapters/agy/stop-hook.js'" }],
//     "Stop": [{ "command": "node '<maestro>/dist/maestro/adapters/agy/stop-hook.js'" }]
//   }
//
// It acts only in an agy that Maestro launched (MAESTRO_AGY_RUN set). It reads
// only the hook payload agy sends: never agy's login, tokens or settings.
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isRecord } from "../../core/config/type-guards.js";
import { AGY_PANE_ENV, AGY_RUN_ENV, exitSidecarFile, sessionRecordFile, stopRecordFile, textField, writeJsonAtomic, } from "./protocol.js";
function herdrReportState(pane, state) {
    execFileSync("herdr", [
        "pane",
        "report-agent",
        "--source",
        "maestro-agy",
        "--agent",
        "agy",
        "--state",
        state,
        pane,
    ], { stdio: "ignore", timeout: 3_000 });
}
const field = (payload, key) => textField(payload[key]);
/** Stops at a limit: agy quit before the task said it was done. */
const LIMIT_STOPS = new Set([
    "MAX_INVOCATIONS",
    "MAX_TOKEN_BUDGET_EXCEEDED",
    "MAX_FORCED_INVOCATIONS",
    "TERMINAL_CUSTOM_HOOK",
]);
/**
 * Handle one hook invocation; returns the JSON agy reads from stdout. `{}`
 * lets agy stop as it would have: the hook never keeps it going.
 */
export function runAgyHook(input, env, deps = { reportState: herdrReportState }) {
    const run = env[AGY_RUN_ENV];
    if (!run)
        return "{}";
    let payload;
    try {
        const value = JSON.parse(input);
        if (!isRecord(value))
            return "{}";
        payload = value;
    }
    catch {
        return "{}";
    }
    const record = {
        ...(field(payload, "conversationId") && {
            conversationId: field(payload, "conversationId"),
        }),
        ...(field(payload, "rootConversationId") && {
            rootConversationId: field(payload, "rootConversationId"),
        }),
        ...(field(payload, "transcriptPath") && {
            transcriptPath: field(payload, "transcriptPath"),
        }),
    };
    // One of agy's own subagents (browser, workflows) also runs this hook with
    // the same environment; only the root conversation speaks for the run.
    const root = field(payload, "rootConversationId");
    if (root && root !== field(payload, "conversationId"))
        return "{}";
    const event = field(payload, "hookEventName") ?? "Stop";
    if (event === "SessionStart") {
        writeJsonAtomic(sessionRecordFile(run), record);
        return "{}";
    }
    // continuationActive is unreliable; fullyIdle alone says background work ended.
    if (event !== "Stop" || payload.fullyIdle !== true)
        return "{}";
    const reason = field(payload, "terminationReason");
    const error = field(payload, "error");
    writeJsonAtomic(stopRecordFile(run), {
        ...record,
        ...(reason && { terminationReason: reason }),
        ...(error && { error }),
    });
    // An Escape in the pane cancels the turn, not the run: agy keeps the
    // conversation open for the parent's next message, as a Pi child does.
    if (reason !== "USER_CANCELED")
        writeJsonAtomic(exitSidecarFile(run), reason === "ERROR" || error
            ? {
                type: "error",
                errorMessage: error ?? "agy stopped with terminationReason ERROR",
            }
            : reason && LIMIT_STOPS.has(reason)
                ? {
                    type: "error",
                    errorMessage: `agy stopped at ${reason}; the task may be unfinished`,
                }
                : { type: "done" });
    const pane = env[AGY_PANE_ENV];
    if (pane)
        try {
            deps.reportState?.(pane, "idle");
        }
        catch {
            /* the sidecar is the completion evidence; the state report is display */
        }
    return "{}";
}
/** Whether this module is the script node ran, through any symlink in its path. */
function isMain(argv1) {
    if (!argv1)
        return false;
    try {
        return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
    }
    catch {
        return false;
    }
}
if (isMain(process.argv[1])) {
    let output = "{}";
    try {
        output = runAgyHook(readFileSync(0, "utf8"), process.env);
    }
    catch {
        /* fail open: agy logs a hook failure and stops as usual */
    }
    process.stdout.write(output);
}
//# sourceMappingURL=stop-hook.js.map