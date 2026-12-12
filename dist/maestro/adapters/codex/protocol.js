// weihung fork: codex harness. Everything the parent and a codex child agree
// on: the run file, the files the launch line writes beside it, how `codex
// exec --json` events yield the session id and a failure, and the brief.
import { readFileSync } from "node:fs";
import { isRecord } from "../../core/config/type-guards.js";
import { QUESTION_BEGIN, QUESTION_END, QUESTION_PLACEHOLDER, textField, } from "../agy/protocol.js";
export { writeJsonAtomic } from "../agy/protocol.js";
/**
 * Set only on a `codex exec` that Maestro launched: the path of its run file.
 * Nothing reads it today; it marks the process as a Maestro child for hooks.
 */
export const CODEX_RUN_ENV = "MAESTRO_CODEX_RUN";
/** The sandboxes a codex child may run in; never `danger-full-access`. */
export const CODEX_SANDBOXES = ["read-only", "workspace-write"];
/** The sandbox a value names, or undefined for anything wider or unknown. */
export function parseCodexSandbox(value) {
    switch (value) {
        case "read-only":
        case "workspace-write":
            return value;
        default:
            return undefined;
    }
}
// The run file sits beside what its launch line writes.
/** `codex exec --json` stdout: one event per line. */
export const codexEventsFile = (runFile) => `${runFile}.events.jsonl`;
/** `codex exec -o`: the last message of the agent. */
export const codexLastMessageFile = (runFile) => `${runFile}.last.md`;
/** codex exec's exit code, written by the launch line after it exits. */
export const codexExitCodeFile = (runFile) => `${runFile}.code`;
/** The completion sidecar Pi children also use; it wakes the parent. */
export const codexExitSidecarFile = (runFile) => `${runFile}.exit`;
function readJsonRecord(path) {
    try {
        const value = JSON.parse(readFileSync(path, "utf8"));
        return isRecord(value) ? value : undefined;
    }
    catch {
        return undefined;
    }
}
export function readCodexRunFile(path) {
    const raw = readJsonRecord(path);
    const id = textField(raw?.id);
    const model = textField(raw?.model);
    const cwd = textField(raw?.cwd);
    const sandbox = parseCodexSandbox(textField(raw?.sandbox));
    if (!raw ||
        raw.kind !== "maestro-codex-run" ||
        raw.version !== 1 ||
        !id ||
        !model ||
        !cwd ||
        !sandbox)
        return undefined;
    const effort = textField(raw.effort);
    const sessionId = textField(raw.sessionId);
    return {
        version: 1,
        kind: "maestro-codex-run",
        id,
        name: textField(raw.name) ?? "codex",
        cwd,
        model,
        sandbox,
        ...(effort && { effort }),
        ...(sessionId && { sessionId }),
    };
}
/** Whether a path names a codex run file rather than a Pi session. */
export function isCodexRunFile(path) {
    return path.endsWith(".codex.json") && readCodexRunFile(path) !== undefined;
}
/**
 * Read `codex exec --json` events. An `item.completed` whose item is an
 * `error` is a warning (a deprecated setting), never the run's failure.
 */
export function readCodexEvents(path) {
    let lines;
    try {
        lines = readFileSync(path, "utf8").split("\n");
    }
    catch {
        return { completed: false };
    }
    let sessionId;
    let completed = false;
    let turnFailure;
    let lastError;
    for (const line of lines) {
        if (!line.trim())
            continue;
        let event;
        try {
            const value = JSON.parse(line);
            if (!isRecord(value))
                continue;
            event = value;
        }
        catch {
            continue;
        }
        if (event.type === "thread.started")
            sessionId = textField(event.thread_id) ?? sessionId;
        else if (event.type === "turn.completed")
            completed = true;
        else if (event.type === "turn.failed") {
            const error = isRecord(event.error) ? event.error : undefined;
            turnFailure = unwrapMessage(textField(error?.message)) ?? turnFailure;
        }
        else if (event.type === "error")
            lastError = unwrapMessage(textField(event.message)) ?? lastError;
    }
    const failure = turnFailure ?? lastError;
    return {
        ...(sessionId && { sessionId }),
        completed,
        ...(failure && { failure }),
    };
}
/** An API error arrives as its JSON body; its inner message is the reason. */
function unwrapMessage(message) {
    if (!message?.trim().startsWith("{"))
        return message;
    try {
        const body = JSON.parse(message);
        const inner = isRecord(body) && isRecord(body.error) ? body.error : body;
        return (isRecord(inner) && textField(inner.message)) || message;
    }
    catch {
        return message;
    }
}
/**
 * The task as the prompt `codex exec` reads on stdin: the role's
 * instructions, when it has any, then the task.
 */
export function buildCodexBrief(input) {
    const instructions = input.instructions?.trim();
    return [
        `You are running as a subagent named ${JSON.stringify(input.name)} (run ${input.id}) for a parent agent, through codex exec.`,
        "Your final message is your result: your parent reads only that message, not your commentary or tool calls, so make it complete on its own.",
        "Your parent cannot answer while you run. When you need its decision before you can go on, end your final message with this block and stop; its answer arrives when it resumes this session:",
        QUESTION_BEGIN,
        QUESTION_PLACEHOLDER,
        QUESTION_END,
        "",
        ...(instructions ? ["Role instructions:", instructions, ""] : []),
        "Task:",
        input.task,
    ].join("\n");
}
//# sourceMappingURL=protocol.js.map