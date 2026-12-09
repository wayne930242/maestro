import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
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
	readAgyRecord,
	readAgyRunFile,
	readAgyTranscript,
	sessionRecordFile,
	stopRecordFile,
} from "../../maestro/adapters/agy/protocol.ts";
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
		assert.equal(flattenSteer(" a \r\n\n b\n"), "a b");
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
