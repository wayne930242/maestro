/**
 * What a child's `subagent_done` would lose, asked back once before it closes.
 * The caller gets the child's last text as its report, so a child that wrote
 * nothing since its last work would return an older message as its result, and
 * one whose own subagents still run would drop what they return.
 */

import type { SessionEntry } from "@earendil-works/pi-coding-agent";

const DONE_TOOL = "subagent_done";

/** Custom messages that bring the child new material from its own subagents. */
const CHILD_DELIVERIES: ReadonlySet<string> = new Set([
	"subagent_result",
	"subagent_ping",
]);

/**
 * Whether the child wrote no text since its last work: a tool result, or a
 * delivery from its own subagents. Prompts are not work, so a child asked to
 * close (the done nudge, a user's approval) keeps its previous answer as the
 * report. Text in the message that makes this call counts, whatever tools run
 * beside it.
 */
export function isReportMissing(
	branch: readonly SessionEntry[],
	toolCallId: string,
): boolean {
	let worked = false;
	let prompted = false;
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i];
		if (entry.type === "custom_message") {
			if (CHILD_DELIVERIES.has(entry.customType)) worked = true;
			continue;
		}
		if (entry.type !== "message") continue;
		const { message } = entry;
		if (message.role === "user") prompted = true;
		// A refused call's own result is no work.
		else if (message.role === "toolResult")
			worked ||= message.toolName !== DONE_TOOL;
		else if (message.role === "assistant") {
			const content = message.content ?? [];
			if (!content.some((block) => block.type === "text" && block.text.trim()))
				continue;
			return (
				worked &&
				!content.some(
					(block) => block.type === "toolCall" && block.id === toolCallId,
				)
			);
		}
	}
	return worked || prompted;
}

export interface DoneMissing {
	/** The child's own subagents whose results have not reached it. */
	undeliveredChildren: number;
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
		refuse({ undeliveredChildren, reportMissing }) {
			const children = undeliveredChildren > 0;
			if (!(children && !askedChildren) && !(reportMissing && !askedReport))
				return undefined;
			askedChildren ||= children;
			askedReport ||= reportMissing;
			const answer = ["Session not closed yet."];
			if (children)
				answer.push(
					`${undeliveredChildren === 1 ? "1 subagent you launched is" : `${undeliveredChildren} subagents you launched are`} still running, and closing now drops what they return. To wait, end your turn without calling subagent_done; each result arrives as a message.`,
				);
			if (reportMissing)
				answer.push(
					"You have written no report since your last work, so your caller would not get your result. Write your final report as text, then call subagent_done.",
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
