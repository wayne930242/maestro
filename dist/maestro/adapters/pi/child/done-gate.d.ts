/**
 * What a child's `subagent_done` would lose, asked back once before it closes.
 * The caller gets the child's last text as its report, so a child that wrote
 * nothing since its last work would return an older message as its result, and
 * one whose own subagents still run would drop what they return.
 */
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
/**
 * Whether the child wrote no text since its last work: a tool call, or a
 * delivery from its own subagents. Prompts are not work, so a child asked to
 * close (the done nudge, a user's approval) keeps its previous answer as the
 * report. Tools called beside `subagent_done` run with that message's text, not
 * after it; without text they are work, though their results are not in the
 * branch yet.
 */
export declare function isReportMissing(branch: readonly SessionEntry[]): boolean;
export interface DoneMissing {
    /** The child's own subagents that still run. */
    runningChildren: number;
    /** Those that returned during this turn: Pi hands over the result after it. */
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
export declare function createDoneGate(): DoneGate;
//# sourceMappingURL=done-gate.d.ts.map