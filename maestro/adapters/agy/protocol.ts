// weihung fork: agy harness. Everything the parent and an agy child agree on:
// the environment the launch sets, the files it writes, the fixed report and
// question blocks, and how a transcript yields the child's final message.
import { readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	isNonEmptyString,
	isRecord,
	type JsonObject,
} from "../../core/config/type-guards.ts";

/**
 * Set only on an agy child that Maestro launched: the path of its run file.
 * The shared Stop hook acts only when it is set, so a user's own agy sessions
 * are never touched.
 */
export const AGY_RUN_ENV = "MAESTRO_AGY_RUN";
/** The child's own Herdr pane, for the hook's state report. */
export const AGY_PANE_ENV = "MAESTRO_AGY_PANE";

export const REPORT_BEGIN = "=== MAESTRO REPORT BEGIN ===";
export const REPORT_END = "=== MAESTRO REPORT END ===";
export const QUESTION_BEGIN = "=== MAESTRO QUESTION BEGIN ===";
export const QUESTION_END = "=== MAESTRO QUESTION END ===";

/** The run's own record: the path the parent treats as the child's session file. */
export type AgyRunFile = {
	version: 1;
	kind: "maestro-agy-run";
	id: string;
	name: string;
	cwd: string;
	/** agy's own model name (the part after `agy/`). */
	model: string;
	effort?: string;
	/** Learned from the hook; what a resume continues. */
	conversationId?: string;
	transcriptPath?: string;
};

/** What the hook saw when agy's loop stopped fully idle. */
export type AgyStopRecord = {
	conversationId?: string;
	transcriptPath?: string;
	terminationReason?: string;
	error?: string;
};

export type AgyFinal =
	| { kind: "report"; body: string }
	| { kind: "question"; body: string }
	| { kind: "none" };

/** The run file sits beside its sidecars: `.exit`, `.stop.json`, `.session.json`. */
export const stopRecordFile = (runFile: string) => `${runFile}.stop.json`;
export const sessionRecordFile = (runFile: string) => `${runFile}.session.json`;
export const exitSidecarFile = (runFile: string) => `${runFile}.exit`;

/** Atomic for the parent's directory watch: write a sibling, then rename. */
export function writeJsonAtomic(path: string, value: JsonObject): void {
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(value), "utf8");
	renameSync(temporary, path);
}

function readJsonRecord(path: string): JsonObject | undefined {
	try {
		const value = JSON.parse(readFileSync(path, "utf8"));
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

/** A nonempty string field of a parsed record, else undefined. */
export function textField(value: any): string | undefined {
	return isNonEmptyString(value) ? value : undefined;
}

export function readAgyRunFile(path: string): AgyRunFile | undefined {
	const raw = readJsonRecord(path);
	const id = textField(raw?.id);
	const model = textField(raw?.model);
	const cwd = textField(raw?.cwd);
	if (
		!raw ||
		raw.kind !== "maestro-agy-run" ||
		raw.version !== 1 ||
		!id ||
		!model ||
		!cwd
	)
		return undefined;
	const effort = textField(raw.effort);
	const conversationId = textField(raw.conversationId);
	const transcriptPath = textField(raw.transcriptPath);
	return {
		version: 1,
		kind: "maestro-agy-run",
		id,
		name: textField(raw.name) ?? "agy",
		cwd,
		model,
		...(effort && { effort }),
		...(conversationId && { conversationId }),
		...(transcriptPath && { transcriptPath }),
	};
}

/** Whether a path names an agy run file rather than a Pi session. */
export function isAgyRunFile(path: string): boolean {
	return path.endsWith(".agy.json") && readAgyRunFile(path) !== undefined;
}

/** The stop record, or the session-start record when no stop was recorded. */
export function readAgyRecord(path: string): AgyStopRecord | undefined {
	const raw = readJsonRecord(path);
	if (!raw) return undefined;
	const conversationId = textField(raw.conversationId);
	const transcriptPath = textField(raw.transcriptPath);
	const terminationReason = textField(raw.terminationReason);
	const error = textField(raw.error);
	return {
		...(conversationId && { conversationId }),
		...(transcriptPath && { transcriptPath }),
		...(terminationReason && { terminationReason }),
		...(error && { error }),
	};
}

/**
 * The last complete report or question block in a message; a block the
 * child left unterminated does not count.
 */
export function parseAgyFinal(message: string): AgyFinal {
	let best: AgyFinal = { kind: "none" };
	let at = -1;
	for (const [kind, begin, end] of [
		["report", REPORT_BEGIN, REPORT_END],
		["question", QUESTION_BEGIN, QUESTION_END],
	] as const) {
		const start = message.lastIndexOf(begin);
		if (start < 0 || start < at) continue;
		const stop = message.indexOf(end, start + begin.length);
		if (stop < 0) continue;
		at = start;
		best = { kind, body: message.slice(start + begin.length, stop).trim() };
	}
	return best;
}

export interface AgyTranscriptTail {
	/** Content of the last model response with content after the last user input. */
	finalText?: string;
	/** User inputs seen, the launch's and each steer's. */
	userInputs: number;
}

/**
 * agy's transcript is JSONL with `type` USER_INPUT / PLANNER_RESPONSE steps.
 * The final message is the last PLANNER_RESPONSE with content after the last
 * USER_INPUT: an earlier turn's answer never stands in for the latest one.
 */
export function readAgyTranscript(path: string): AgyTranscriptTail {
	let lines: string[];
	try {
		lines = readFileSync(path, "utf8").split("\n");
	} catch {
		return { userInputs: 0 };
	}
	let finalText: string | undefined;
	let userInputs = 0;
	for (const line of lines) {
		if (!line.trim()) continue;
		let step: JsonObject;
		try {
			const value = JSON.parse(line);
			if (!isRecord(value)) continue;
			step = value;
		} catch {
			continue;
		}
		const content = textField(step.content);
		if (step.type === "USER_INPUT") {
			userInputs++;
			finalText = undefined;
		} else if (step.type === "PLANNER_RESPONSE" && content?.trim())
			finalText = content;
	}
	return finalText === undefined ? { userInputs } : { finalText, userInputs };
}

/** The task as agy's first user message; never a system prompt. */
export function buildAgyBrief(input: {
	name: string;
	id: string;
	task: string;
}): string {
	return [
		`You are running as a subagent named ${JSON.stringify(input.name)} (run ${input.id}) for a parent agent.`,
		"Your parent talks to you only through Herdr, the terminal multiplexer this pane runs in: its messages arrive typed into this pane as new user messages, and it reads your final message from this pane when your turn ends. Do not try to reach it any other way; it does not see your tool calls.",
		"End every turn with exactly one of these blocks as the last part of your final message.",
		"",
		"When the task is done, or you cannot finish it:",
		REPORT_BEGIN,
		"<what you changed and why, what you checked and what you saw, what is left>",
		REPORT_END,
		"",
		"When you need your parent's decision before you can go on:",
		QUESTION_BEGIN,
		"<one question, the options you see, and your recommendation>",
		QUESTION_END,
		"After a question, end your turn; the answer arrives in this pane.",
		"",
		"Task:",
		input.task,
	].join("\n");
}

/** Herdr types a steer as one line: a newline would submit part of it early. */
export function flattenSteer(message: string): string {
	return message
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.join(" ");
}
