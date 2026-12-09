import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	symlinkSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildAgyBrief,
	exitSidecarFile,
	flattenSteer,
	isAgyRunFile,
	parseAgyFinal,
	parsePaneFinal,
	readAgyRecord,
	readAgyRunFile,
	readAgyTranscript,
	sessionRecordFile,
	stopRecordFile,
} from "../../maestro/adapters/agy/protocol.ts";
import {
	acquireAgySlot,
	type AgySlot,
} from "../../maestro/adapters/agy/slots.ts";
import { runAgyHook } from "../../maestro/adapters/agy/stop-hook.ts";
import { HOOK_SCRIPT, question, report } from "./agy-fixture.ts";

function tmp(run: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "maestro-agy-protocol-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("agy protocol", () => {
	it("reads the last complete block of a final message", () => {
		assert.deepEqual(parseAgyFinal(report("done")), {
			kind: "report",
			body: "done",
		});
		assert.deepEqual(parseAgyFinal(`${report("early")}\n${question("A?")}`), {
			kind: "question",
			body: "A?",
		});
		assert.deepEqual(parseAgyFinal(`${question("A?")}\n${report("late")}`), {
			kind: "report",
			body: "late",
		});
		// An unterminated block counts for nothing; an earlier complete one stands.
		assert.deepEqual(
			parseAgyFinal(`${report("whole")}\n=== MAESTRO QUESTION BEGIN ===\ncut`),
			{ kind: "report", body: "whole" },
		);
		assert.deepEqual(parseAgyFinal("no block"), { kind: "none" });
	});

	it("takes the final message after the last user input", () =>
		tmp((dir) => {
			const path = join(dir, "transcript.jsonl");
			assert.deepEqual(readAgyTranscript(path), { userInputs: 0 });
			writeFileSync(
				path,
				[
					{ type: "USER_INPUT", content: "task" },
					{ type: "PLANNER_RESPONSE", content: "first answer" },
					{ type: "USER_INPUT", content: "steer" },
					{ type: "PLANNER_RESPONSE", content: "", tool_calls: [{}] },
					{ type: "GENERIC", content: "tool output" },
				]
					.map((step) => JSON.stringify(step))
					.concat(["not json", "7"])
					.join("\n") + "\n\n",
			);
			// The steer's turn has no answer yet: the earlier one never stands in.
			assert.deepEqual(readAgyTranscript(path), { userInputs: 2 });
			writeFileSync(
				path,
				`${readFileSync(path, "utf8")}${JSON.stringify({ type: "PLANNER_RESPONSE", content: "second" })}\n`,
			);
			assert.deepEqual(readAgyTranscript(path), {
				finalText: "second",
				userInputs: 2,
			});
		}));

	it("validates run files and hook records", () =>
		tmp((dir) => {
			const run = join(dir, "x.agy.json");
			assert.equal(readAgyRunFile(run), undefined);
			writeFileSync(run, "[]");
			assert.equal(readAgyRunFile(run), undefined);
			writeFileSync(
				run,
				JSON.stringify({
					kind: "maestro-agy-run",
					version: 1,
					id: "i",
					cwd: dir,
				}),
			);
			assert.equal(readAgyRunFile(run), undefined);
			writeFileSync(
				run,
				JSON.stringify({
					kind: "maestro-agy-run",
					version: 1,
					id: "i",
					cwd: dir,
					model: "m",
					effort: "high",
					conversationId: "c",
					transcriptPath: "/t",
				}),
			);
			assert.deepEqual(readAgyRunFile(run), {
				version: 1,
				kind: "maestro-agy-run",
				id: "i",
				name: "agy",
				cwd: dir,
				model: "m",
				effort: "high",
				conversationId: "c",
				transcriptPath: "/t",
			});
			assert.equal(isAgyRunFile(run), true);
			const session = join(dir, "x.jsonl");
			writeFileSync(session, "{}");
			assert.equal(isAgyRunFile(session), false);
			assert.equal(readAgyRecord(join(dir, "missing")), undefined);
			writeFileSync(
				join(dir, "r"),
				JSON.stringify({ conversationId: 1, error: "e" }),
			);
			assert.deepEqual(readAgyRecord(join(dir, "r")), { error: "e" });
		}));

	it("briefs agy as a user message and flattens steers", () => {
		const brief = buildAgyBrief({ name: "W", id: "r1", task: "Do X." });
		assert.match(brief, /^You are running as a subagent named "W" \(run r1\)/);
		assert.match(brief, /Do not try to reach it any other way/);
		assert.ok(brief.endsWith("\n\nTask:\nDo X."));
		assert.equal(flattenSteer(" a \r\n\n b\n"), "Parent: a b");
		// R-F004: never a slash command or bash mode, never a stray control key.
		assert.equal(
			flattenSteer("/logout\rnow\u2028!rm\u2029x\u0007\u001b[A"),
			"Parent: /logout now !rm x [A",
		);
		assert.match(brief, /Messages from your parent start with "Parent: "/);
	});
	// R-F002: a tool-calling response's narration is never the final reply.
	it("takes the final reply only from a response without tool calls", () =>
		tmp((dir) => {
			const path = join(dir, "transcript.jsonl");
			writeFileSync(
				path,
				[
					{ type: "USER_INPUT", content: "task" },
					{ type: "PLANNER_RESPONSE", content: "final reply", tool_calls: [] },
					{
						type: "PLANNER_RESPONSE",
						content: "Let me also check one thing.",
						tool_calls: [{ name: "run_command" }],
					},
				]
					.map((step) => JSON.stringify(step))
					.join("\n"),
			);
			assert.deepEqual(readAgyTranscript(path), {
				finalText: "final reply",
				userInputs: 1,
			});
		}));

	// R-F002: the pane still shows the brief's example blocks and older turns.
	it("reads a pane block only after the last message the parent typed", () => {
		const brief = buildAgyBrief({ name: "W", id: "r1", task: "Say hi" });
		assert.deepEqual(parsePaneFinal(`${brief}\nPlain answer.`, "Say hi"), {
			kind: "none",
		});
		assert.deepEqual(
			parsePaneFinal(
				`${brief}\n${report("turn 1")}\n> Parent: also check lint\nLint clean.`,
				"Parent: also check lint",
			),
			{ kind: "none" },
		);
		assert.deepEqual(
			parsePaneFinal(`${brief}\n${report("turn 1")}`, "Say hi"),
			{ kind: "report", body: "turn 1" },
		);
		// RR2-F003: the pane wraps a long sent line.
		assert.deepEqual(
			parsePaneFinal(
				`${report("turn 1")}\n> Parent: also check lint an\n  d the formatter too\nLint clean.`,
				"Parent: also check lint and the formatter too",
			),
			{ kind: "none" },
		);
		// A sent line the pane no longer shows: the placeholders still never count.
		assert.deepEqual(parsePaneFinal(brief, "gone"), { kind: "none" });
	});
});

describe("agy hook", () => {
	const env = (run: string) => ({
		MAESTRO_AGY_RUN: run,
		MAESTRO_AGY_PANE: "p1",
	});
	const stop = (extra: Record<string, string | boolean> = {}) =>
		JSON.stringify({
			hookEventName: "Stop",
			conversationId: "c1",
			transcriptPath: "/t.jsonl",
			fullyIdle: true,
			terminationReason: "NO_TOOL_CALL",
			...extra,
		});

	it("acts only in an agy Maestro launched", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			assert.equal(runAgyHook(stop(), {}), "{}");
			assert.equal(existsSync(exitSidecarFile(run)), false);
			assert.equal(runAgyHook("not json", env(run)), "{}");
			assert.equal(runAgyHook("[1]", env(run)), "{}");
			// Background work still running: not the end of the turn.
			assert.equal(runAgyHook(stop({ fullyIdle: false }), env(run)), "{}");
			assert.equal(
				runAgyHook(stop({ hookEventName: "PreInvocation" }), env(run)),
				"{}",
			);
			assert.equal(existsSync(exitSidecarFile(run)), false);
		}));

	it("records the session start, the stop and the completion sidecar", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			runAgyHook(stop({ hookEventName: "SessionStart" }), env(run));
			assert.deepEqual(readAgyRecord(sessionRecordFile(run)), {
				conversationId: "c1",
				transcriptPath: "/t.jsonl",
			});
			const states: string[] = [];
			assert.equal(
				runAgyHook(stop(), env(run), {
					reportState: (pane, state) => states.push(`${pane}:${state}`),
				}),
				"{}",
			);
			assert.deepEqual(states, ["p1:idle"]);
			assert.deepEqual(readAgyRecord(stopRecordFile(run)), {
				conversationId: "c1",
				transcriptPath: "/t.jsonl",
				terminationReason: "NO_TOOL_CALL",
			});
			assert.deepEqual(JSON.parse(readFileSync(exitSidecarFile(run), "utf8")), {
				type: "done",
			});
			// A failing state report never blocks agy.
			runAgyHook(stop({ terminationReason: "ERROR" }), env(run), {
				reportState() {
					throw new Error("herdr down");
				},
			});
			assert.deepEqual(JSON.parse(readFileSync(exitSidecarFile(run), "utf8")), {
				type: "error",
				errorMessage: "agy stopped with terminationReason ERROR",
			});
			runAgyHook(stop({ error: "model overloaded" }), { MAESTRO_AGY_RUN: run });
			assert.deepEqual(JSON.parse(readFileSync(exitSidecarFile(run), "utf8")), {
				type: "error",
				errorMessage: "model overloaded",
			});
		}));

	it("leaves an Escape-cancelled turn open", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			runAgyHook(stop({ terminationReason: "USER_CANCELED" }), env(run), {});
			assert.equal(
				readAgyRecord(stopRecordFile(run))?.terminationReason,
				"USER_CANCELED",
			);
			assert.equal(existsSync(exitSidecarFile(run)), false);
		}));

	// R-F001: an agy subagent's Stop is not the run's end.
	it("ignores a Stop or session start from one of agy's own subagents", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			runAgyHook(
				stop({ conversationId: "sub-7", rootConversationId: "root-1" }),
				env(run),
				{},
			);
			runAgyHook(
				stop({
					hookEventName: "SessionStart",
					conversationId: "sub-7",
					rootConversationId: "root-1",
				}),
				env(run),
				{},
			);
			assert.equal(existsSync(exitSidecarFile(run)), false);
			assert.equal(existsSync(stopRecordFile(run)), false);
			assert.equal(existsSync(sessionRecordFile(run)), false);
			runAgyHook(
				stop({ conversationId: "root-1", rootConversationId: "root-1" }),
				env(run),
				{},
			);
			assert.ok(existsSync(exitSidecarFile(run)));
		}));

	// R-F009: a limit stop leaves the task possibly unfinished.
	it("reports a limit stop as an error", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			for (const reason of [
				"MAX_INVOCATIONS",
				"MAX_TOKEN_BUDGET_EXCEEDED",
				"MAX_FORCED_INVOCATIONS",
				"TERMINAL_CUSTOM_HOOK",
			]) {
				runAgyHook(stop({ terminationReason: reason }), env(run), {});
				assert.deepEqual(
					JSON.parse(readFileSync(exitSidecarFile(run), "utf8")),
					{
						type: "error",
						errorMessage: `agy stopped at ${reason}; the task may be unfinished`,
					},
				);
			}
		}));

	// R-F003: an install path through a symlink still runs the hook.
	it("runs through a symlinked install path", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			const link = join(dir, "hook-link.ts");
			symlinkSync(HOOK_SCRIPT, link);
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--no-warnings", link],
				{
					input: stop(),
					env: { PATH: "/nonexistent", ...env(run) },
					encoding: "utf8",
				},
			);
			assert.equal(result.stdout, "{}");
			assert.ok(existsSync(exitSidecarFile(run)));
		}));

	it("runs as agy's hook command: stdin in, JSON out", () =>
		tmp((dir) => {
			const run = join(dir, "r.agy.json");
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--no-warnings", HOOK_SCRIPT],
				{
					input: stop(),
					env: { PATH: "/nonexistent", ...env(run) },
					encoding: "utf8",
				},
			);
			assert.equal(result.status, 0);
			assert.equal(result.stdout, "{}");
			assert.ok(existsSync(exitSidecarFile(run)));
			const outside = spawnSync(
				process.execPath,
				["--experimental-strip-types", "--no-warnings", HOOK_SCRIPT],
				{ input: stop(), env: { PATH: "/nonexistent" }, encoding: "utf8" },
			);
			assert.equal(outside.stdout, "{}");
		}));
});

describe("agy slots", () => {
	// R-F005: of two parents reclaiming one stale slot, the later never moves
	// the earlier one's live claim away.
	it("keeps a claim made while another parent was reclaiming", () =>
		tmp((dir) => {
			const dead = 2 ** 22 + 4242;
			writeFileSync(
				join(dir, "slot-0.json"),
				JSON.stringify({ pid: dead, run: "dead-run" }),
			);
			const kill = process.kill;
			let first: AgySlot | undefined;
			let interleaved = false;
			// SAFETY: the stand-in keeps process.kill's call shape and forwards every call.
			process.kill = ((pid: number, signal?: string | number) => {
				// Parent A reclaims and claims between B's read and B's rename.
				if (pid === dead && !interleaved) {
					interleaved = true;
					first = acquireAgySlot(dir, "run-A", { max: 1 });
				}
				return kill.call(process, pid, signal);
			}) as typeof process.kill;
			try {
				assert.throws(
					() => acquireAgySlot(dir, "run-B", { max: 1 }),
					/at most 1 children at a time on this machine; busy: run-A/,
				);
			} finally {
				process.kill = kill;
			}
			assert.deepEqual(
				JSON.parse(readFileSync(join(dir, "slot-0.json"), "utf8")).run,
				"run-A",
			);
			assert.deepEqual(readdirSync(dir), ["slot-0.json"]);
			first?.release();
			assert.deepEqual(readdirSync(dir), []);
		}));
});
