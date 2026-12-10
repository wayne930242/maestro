import { type JsonObject } from "../../core/config/type-guards.ts";
/**
 * Set only on an agy child that Maestro launched: the path of its run file.
 * The shared Stop hook acts only when it is set, so a user's own agy sessions
 * are never touched.
 */
export declare const AGY_RUN_ENV = "MAESTRO_AGY_RUN";
/** The child's own Herdr pane, for the hook's state report. */
export declare const AGY_PANE_ENV = "MAESTRO_AGY_PANE";
export declare const REPORT_BEGIN = "=== MAESTRO REPORT BEGIN ===";
export declare const REPORT_END = "=== MAESTRO REPORT END ===";
export declare const QUESTION_BEGIN = "=== MAESTRO QUESTION BEGIN ===";
export declare const QUESTION_END = "=== MAESTRO QUESTION END ===";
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
    /** Set by agy inside its own subagents: the conversation they serve. */
    rootConversationId?: string;
    transcriptPath?: string;
    terminationReason?: string;
    error?: string;
};
export type AgyFinal = {
    kind: "report";
    body: string;
} | {
    kind: "question";
    body: string;
} | {
    kind: "none";
};
/** The run file sits beside its sidecars: `.exit`, `.stop.json`, `.session.json`. */
export declare const stopRecordFile: (runFile: string) => string;
export declare const sessionRecordFile: (runFile: string) => string;
export declare const exitSidecarFile: (runFile: string) => string;
/** Atomic for the parent's directory watch: write a sibling, then rename. */
export declare function writeJsonAtomic(path: string, value: JsonObject): void;
/** A nonempty string field of a parsed record, else undefined. */
export declare function textField(value: any): string | undefined;
export declare function readAgyRunFile(path: string): AgyRunFile | undefined;
/** Whether a path names an agy run file rather than a Pi session. */
export declare function isAgyRunFile(path: string): boolean;
/** The stop record, or the session-start record when no stop was recorded. */
export declare function readAgyRecord(path: string): AgyStopRecord | undefined;
/** The brief's example block bodies: never a child's answer. */
export declare const REPORT_PLACEHOLDER = "<what you changed and why, what you checked and what you saw, what is left>";
export declare const QUESTION_PLACEHOLDER = "<one question, the options you see, and your recommendation>";
/** Every message the parent types into an agy pane starts with this. */
export declare const PARENT_LEAD = "Parent: ";
/**
 * The last complete report or question block in a message; a block the
 * child left unterminated, or the brief's example, does not count.
 */
export declare function parseAgyFinal(message: string): AgyFinal;
/**
 * A block shown in the pane counts only after the last text the parent typed
 * (the brief's task or a message): an earlier turn's block is not this
 * turn's answer.
 */
export declare function parsePaneFinal(screen: string, lastSent?: string): AgyFinal;
export interface AgyTranscriptTail {
    /** Model recorded on this turn's last planner response, including tool calls. */
    model?: string;
    /** Content of the last model response with content after the last user input. */
    finalText?: string;
    /** User inputs seen, the launch's and each steer's. */
    userInputs: number;
}
/**
 * agy's transcript is JSONL with `type` USER_INPUT / PLANNER_RESPONSE steps.
 * The final message is the last PLANNER_RESPONSE with content and no tool
 * calls after the last USER_INPUT: an earlier turn's answer never stands in
 * for the latest one.
 */
export declare function readAgyTranscript(path: string): AgyTranscriptTail;
/** The task as agy's first user message; never a system prompt. */
export declare function buildAgyBrief(input: {
    name: string;
    id: string;
    task: string;
}): string;
/**
 * Herdr types a message as one line after the fixed lead: a newline would
 * submit part of it early, a leading `/` or `!` would be an agy command, and
 * a control character would be a key press. Empty when nothing is left.
 */
export declare function flattenSteer(message: string): string;
//# sourceMappingURL=protocol.d.ts.map