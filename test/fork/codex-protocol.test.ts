import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	buildCodexBrief,
	isCodexRunFile,
	readCodexEvents,
	readCodexRunFile,
} from "../../maestro/adapters/codex/protocol.ts";

function scratch(run: (dir: string) => void) {
	const dir = mkdtempSync(join(tmpdir(), "maestro-codex-protocol-"));
	try {
		run(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

describe("codex protocol", () => {
	it("reads a run file and refuses anything else", () =>
		scratch((dir) => {
			const path = join(dir, "worker-1.codex.json");
			writeFileSync(
				path,
				JSON.stringify({
					version: 1,
					kind: "maestro-codex-run",
					id: "1",
					name: "worker",
					cwd: dir,
					model: "gpt-6.3-astra",
					thinking: "xhigh",
					thinkingSource: "task",
					sessionId: "thread-1",
				}),
			);
			assert.deepEqual(readCodexRunFile(path), {
				version: 1,
				kind: "maestro-codex-run",
				id: "1",
				name: "worker",
				cwd: dir,
				model: "gpt-6.3-astra",
				thinking: "xhigh",
				thinkingSource: "task",
				sessionId: "thread-1",
			});
			assert.equal(isCodexRunFile(path), true);
			// A run file without a model cannot be resumed: it is refused.
			const loose = join(dir, "loose.codex.json");
			writeFileSync(
				loose,
				JSON.stringify({
					version: 1,
					kind: "maestro-codex-run",
					id: "2",
					cwd: dir,
				}),
			);
			assert.equal(readCodexRunFile(loose), undefined);
			// No made-up thinking level: a run file without its recorded one is refused.
			for (const thinking of [
				{},
				{ thinking: "turbo", thinkingSource: "parent" },
				{ thinking: "high", thinkingSource: "guess" },
			]) {
				writeFileSync(
					loose,
					JSON.stringify({
						version: 1,
						kind: "maestro-codex-run",
						id: "2",
						cwd: dir,
						model: "m",
						...thinking,
					}),
				);
				assert.equal(readCodexRunFile(loose), undefined);
			}
			const agy = join(dir, "x.agy.json");
			writeFileSync(
				agy,
				JSON.stringify({
					version: 1,
					kind: "maestro-agy-run",
					id: "3",
					cwd: dir,
					model: "m",
				}),
			);
			assert.equal(isCodexRunFile(agy), false);
			assert.equal(isCodexRunFile(join(dir, "missing.codex.json")), false);
		}));

	it("reads the session id and the turn's failure from --json events", () =>
		scratch((dir) => {
			const path = join(dir, "events.jsonl");
			assert.deepEqual(readCodexEvents(path), { completed: false });
			writeFileSync(
				path,
				[
					JSON.stringify({ type: "thread.started", thread_id: "01a2-thread" }),
					// Item-level errors are warnings (deprecations), not the turn's failure.
					JSON.stringify({
						type: "item.completed",
						item: { type: "error", message: "warn" },
					}),
					JSON.stringify({ type: "turn.started" }),
					"not json",
					JSON.stringify({
						type: "item.completed",
						item: { type: "agent_message", text: "hi" },
					}),
					JSON.stringify({ type: "turn.completed", usage: {} }),
				].join("\n"),
			);
			assert.deepEqual(readCodexEvents(path), {
				sessionId: "01a2-thread",
				completed: true,
			});
			const nested = JSON.stringify({
				type: "error",
				error: {
					message: "Unsupported value: 'none' is not supported.",
					type: "invalid_request_error",
				},
				status: 400,
			});
			writeFileSync(
				path,
				[
					{ type: "thread.started", thread_id: "t2" },
					{ type: "error", message: nested },
					{ type: "turn.failed", error: { message: nested } },
				]
					.map((e) => JSON.stringify(e))
					.join("\n"),
			);
			assert.deepEqual(readCodexEvents(path), {
				sessionId: "t2",
				completed: false,
				failure: "Unsupported value: 'none' is not supported.",
			});
			// A top-level error with no failed turn (a stream that broke) still counts.
			writeFileSync(
				path,
				JSON.stringify({ type: "error", message: "stream disconnected" }),
			);
			assert.deepEqual(readCodexEvents(path), {
				completed: false,
				failure: "stream disconnected",
			});
		}));

	it("puts the role instructions and the task in the brief, the question block for decisions", () => {
		const brief = buildCodexBrief({
			name: "Media tester",
			id: "run-1",
			instructions: "Watch and listen. Report timestamps.",
			task: "Check ./clip.mp4",
		});
		assert.match(brief, /subagent named "Media tester" \(run run-1\)/);
		assert.match(brief, /final message is your result/);
		assert.match(brief, /=== MAESTRO QUESTION BEGIN ===/);
		assert.match(
			brief,
			/Role instructions:\nWatch and listen\. Report timestamps\./,
		);
		assert.ok(brief.endsWith("Task:\nCheck ./clip.mp4"));
		assert.doesNotMatch(
			buildCodexBrief({ name: "n", id: "i", instructions: "  ", task: "t" }),
			/Role instructions/,
		);
	});
});
