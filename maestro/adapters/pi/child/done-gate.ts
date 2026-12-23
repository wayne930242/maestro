/**
 * What a child's `subagent_done` would lose, asked back once before it closes.
 * The caller gets the child's last text as its report, so a child that wrote
 * nothing since its last work would return an older message as its result, and
 * one whose own subagents still run would drop what they return.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { CHILD_DELIVERIES } from "../../../core/undelivered-children.ts";

const DONE_TOOL = "subagent_done";

/**
 * Whether the child wrote no text since its last work: a tool call, or a
 * delivery from its own subagents. Prompts are not work, so a child asked to
 * close (the done nudge, a user's approval) keeps its previous answer as the
 * report. Tools called beside `subagent_done` run with that message's text, not
 * after it; without text they are work, though their results are not in the
 * branch yet.
 */
export function isReportMissing(branch: readonly SessionEntry[]): boolean {
	const work = new Set<string>();
	let delivered = false;
	let prompted = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom_message") {
			if (CHILD_DELIVERIES.has(entry.customType)) delivered = true;
			continue;
		}
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "toolResult") {
			// A refused call's own result is no work.
			if (message.toolName !== DONE_TOOL) work.add(message.toolCallId);
			continue;
		}
		if (message.role === "user") prompted = true;
		if (message.role !== "assistant") continue;
		const content = message.content ?? [];
		const wrote = content.some(
			(block) => block.type === "text" && block.text.trim() !== "",
		);
		const calls = content.flatMap((block) =>
			block.type === "toolCall" ? [block] : [],
		);
		if (calls.some((call) => call.name === DONE_TOOL))
			for (const { id, name } of calls)
				if (wrote) work.delete(id);
				else if (name !== DONE_TOOL) work.add(id);
		if (wrote) return delivered || work.size > 0;
	}
	// No text at all: missing once the child was asked for or did anything.
	return prompted || delivered || work.size > 0;
}

export interface DoneMissing {
	/** The child's own subagents that still run. */
	runningChildren: number;
	/** Those whose result Pi has queued but not handed over yet. */
	returnedChildren: number;
	reportMissing: boolean;
}

export interface DoneGate {
	/** The answer to a call that must not close yet; `undefined` closes. */
	refuse(missing: DoneMissing): string | undefined;
	/** New input started a run: what it leaves missing is asked about again. */
	reset(): void;
}

/** Asks about each missing thing once per run, so a repeated call closes. */
export function createDoneGate(): DoneGate {
	let askedChildren = false;
	let askedReport = false;
	return {
		refuse({ runningChildren, returnedChildren, reportMissing }) {
			const children = runningChildren + returnedChildren > 0;
			if (!(children && !askedChildren) && !(reportMissing && !askedReport))
				return undefined;
			askedChildren ||= children;
			askedReport ||= reportMissing;
			const answer = ["Session not closed yet."];
			if (runningChildren > 0)
				answer.push(
					`${runningChildren === 1 ? "1 subagent you launched is" : `${runningChildren} subagents you launched are`} still running, and closing now drops what they return. To wait, end your turn without calling subagent_done; each result arrives as a message.`,
				);
			if (returnedChildren > 0)
				answer.push(
					returnedChildren === 1
						? "1 subagent you launched just returned, and closing now drops the result. It arrives as a message after this turn; read it before you close."
						: `${returnedChildren} subagents you launched just returned, and closing now drops their results. Each arrives as its own message, possibly one per turn; read them all before you close.`,
				);
			if (reportMissing)
				answer.push(
					"You have written no report since your last work, so your caller would not get your result. Write your final report in full, even if you wrote it before that work, then call subagent_done.",
				);
			answer.push("Calling subagent_done again closes the session as it is.");
			return answer.join(" ");
		},
		reset() {
			askedChildren = false;
			askedReport = false;
		},
	};
}
