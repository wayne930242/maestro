// weihung fork: codex harness. Everything the parent and a codex child agree
// on: the run file, the files the launch line writes beside it, how `codex
// exec --json` events yield the session id and a failure, and the brief.
import { readFileSync } from "node:fs";
import { isRecord, type JsonObject } from "../../core/config/type-guards.ts";
import {
	isThinkingLevel,
	type ResolvedRuntimePlan,
} from "../../core/routing.ts";
import {
	QUESTION_BEGIN,
	QUESTION_END,
	QUESTION_PLACEHOLDER,
	textField,
} from "../agy/protocol.ts";

export { writeJsonAtomic } from "../agy/protocol.ts";

/**
 * Set only on a `codex exec` that Maestro launched: the path of its run file.
 * Nothing reads it today; it marks the process as a Maestro child for hooks.
 */
export const CODEX_RUN_ENV = "MAESTRO_CODEX_RUN";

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

// The run file sits beside what its launch line writes.
/** `codex exec --json` stdout: one event per line. */
export const codexEventsFile = (runFile: string) => `${runFile}.events.jsonl`;
/** `codex exec -o`: the last message of the agent. */
export const codexLastMessageFile = (runFile: string) => `${runFile}.last.md`;
/** codex exec's exit code, written by the launch line after it exits. */
export const codexExitCodeFile = (runFile: string) => `${runFile}.code`;
/** The completion sidecar Pi children also use; it wakes the parent. */
export const codexExitSidecarFile = (runFile: string) => `${runFile}.exit`;

function readJsonRecord(path: string): JsonObject | undefined {
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function readCodexRunFile(path: string): CodexRunFile | undefined {
	const raw = readJsonRecord(path);
	const id = textField(raw?.id);
	const model = textField(raw?.model);
	const cwd = textField(raw?.cwd);
	const thinking = textField(raw?.thinking);
	const thinkingSource = parseThinkingSource(textField(raw?.thinkingSource));
	if (
		!raw ||
		raw.kind !== "maestro-codex-run" ||
		raw.version !== 1 ||
		!id ||
		!model ||
		!cwd ||
		!thinking ||
		!isThinkingLevel(thinking) ||
		!thinkingSource
	)
		return undefined;
	const sessionId = textField(raw.sessionId);
	return {
		version: 1,
		kind: "maestro-codex-run",
		id,
		name: textField(raw.name) ?? "codex",
		cwd,
		model,
		thinking,
		thinkingSource,
		...(sessionId && { sessionId }),
	};
}

function parseThinkingSource(
	value: string | undefined,
): ResolvedRuntimePlan["thinkingSource"] | undefined {
	switch (value) {
		case "request":
		case "agent":
		case "parent":
		case "task":
			return value;
		default:
			return undefined;
	}
}

/** Whether a path names a codex run file rather than a Pi session. */
export function isCodexRunFile(path: string): boolean {
	return path.endsWith(".codex.json") && readCodexRunFile(path) !== undefined;
}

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
export function readCodexEvents(path: string): CodexEvents {
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n");
	} catch {
		return { completed: false };
	}
	let sessionId: string | undefined;
	let completed = false;
	let turnFailure: string | undefined;
	let lastError: string | undefined;
	for (const line of lines) {
		if (!line.trim()) continue;
		let event: JsonObject;
		try {
			const value = JSON.parse(line);
			if (!isRecord(value)) continue;
			event = value;
		} catch {
			continue;
		}
		if (event.type === "thread.started")
			sessionId = textField(event.thread_id) ?? sessionId;
		else if (event.type === "turn.completed") completed = true;
		else if (event.type === "turn.failed") {
			const error = isRecord(event.error) ? event.error : undefined;
			turnFailure = unwrapMessage(textField(error?.message)) ?? turnFailure;
		} else if (event.type === "error")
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
function unwrapMessage(message: string | undefined): string | undefined {
	if (!message?.trim().startsWith("{")) return message;
	try {
		const body = JSON.parse(message);
		const inner = isRecord(body) && isRecord(body.error) ? body.error : body;
		return (isRecord(inner) && textField(inner.message)) || message;
	} catch {
		return message;
	}
}

/**
 * The task as the prompt `codex exec` reads on stdin: the role's
 * instructions, when it has any, then the task.
 */
export function buildCodexBrief(input: {
	name: string;
	id: string;
	task: string;
	instructions?: string;
}): string {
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
