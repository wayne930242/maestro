import "../clean-host-env.ts";
import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	DONE_NUDGE_DELAY_MS,
	DONE_NUDGE_MESSAGE,
} from "../../maestro/adapters/pi/child/done-nudge.ts";
import subagentDoneExtension from "../../maestro/adapters/pi/child/protocol.ts";
import { createLifecycle } from "../../maestro/core/lifecycle.ts";
import { SUBAGENT_RUNTIME_KEY } from "../../maestro/core/undelivered-children.ts";
import type { TrackedRunRow } from "../../maestro/core/tracked-runs.ts";
import type { PiRunRecord } from "../../maestro/runtime/pi-run-session-types.ts";
import { createDelivery } from "../../pi-extension/subagents/delivery.ts";
import type { SubagentRuntime } from "../../pi-extension/subagents/state.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";
import {
	done,
	endSubagents,
	launch,
	liveChild,
	says,
	text as saying,
} from "./live-child-fixture.ts";
import { fixture } from "./pi-run-session-fixture.ts";

// `subagent_done` returns the child's last text as its report. The first call
// that would lose something (no report since the last work, or the child's own
// subagents still out) answers what is missing; a second call closes.

interface Block {
	type: string;
	text?: string;
	id?: string;
	name?: string;
}
interface MessageEntry {
	type: "message";
	message: {
		role: "user" | "assistant" | "toolResult";
		content: Block[];
		stopReason?: "stop";
		toolCallId?: string;
		toolName?: string;
	};
}
interface CustomEntry {
	type: "custom_message";
	customType: string;
	content: string;
	display: boolean;
	details?: { id: string };
}
type Entry = MessageEntry | CustomEntry;
interface ExitSidecar {
	type: string;
	staleReport?: boolean;
}

const text = (value: string): Block => ({ type: "text", text: value });
const call = (id: string, name: string): Block => ({
	type: "toolCall",
	id,
	name,
});
const user = (value: string): MessageEntry => ({
	type: "message",
	message: { role: "user", content: [text(value)] },
});
const assistant = (...content: Block[]): MessageEntry => ({
	type: "message",
	message: { role: "assistant", stopReason: "stop", content },
});
const toolResult = (toolCallId: string, toolName: string): MessageEntry => ({
	type: "message",
	message: { role: "toolResult", toolCallId, toolName, content: [text("ok")] },
});
const childResult: CustomEntry = {
	type: "custom_message",
	customType: "subagent_result",
	content: 'Sub-agent "research" completed (10s).',
	display: true,
};

const CLOSED = "Shutting down subagent session.";
const WAITING = "I launched research and end this turn to wait for its result.";

interface Child {
	branch: Entry[];
	sessionFile: string;
	shutdowns(): number;
	/** Emits one extension event to the child protocol. */
	emit(name: string, event?: { messages?: MessageEntry["message"][] }): void;
	/** The named child's result is sent: its row is gone, and Pi queues the message. */
	returned(name: string): void;
	/** Pi hands the child the oldest queued result. */
	reads(): void;
	/** The child launched one more subagent. */
	launched(name: string): void;
	/** The prompts the child protocol sent into its own session. */
	prompts: string[];
	/** Calls subagent_done as `id`; the branch must already hold that call. */
	done(id: string): Promise<string>;
	exit(): ExitSidecar | undefined;
}

async function withChild(
	run: (child: Child) => Promise<void>,
	children: TrackedRunRow[] = [],
) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "subagents-test-")));
	const keys = [
		"PI_SUBAGENT_AUTO_EXIT",
		"PI_SUBAGENT_PERSISTENT",
		"PI_SUBAGENT_SESSION",
		"PI_SUBAGENT_ID",
		"PI_SUBAGENT_ACTIVITY_FILE",
		"PI_SUBAGENT_PROCESS_FILE",
	];
	const previous = keys.map((key) => [key, process.env[key]] as const);
	// SAFETY: `globalThis` has no index signature for this symbol key; the child
	// protocol reads only `runningSubagents` rows from it.
	const slot = globalThis as typeof globalThis & {
		[SUBAGENT_RUNTIME_KEY]?: SubagentRuntime;
	};
	const previousSlot = slot[SUBAGENT_RUNTIME_KEY];
	for (const key of keys) delete process.env[key];
	const sessionFile = join(dir, "child.jsonl");
	process.env.PI_SUBAGENT_SESSION = sessionFile;
	const {
		api,
		eventHandlers,
		registeredTools,
		sentMessages,
		sentUserMessages,
	} = createMockExtensionApi();
	const runtime: SubagentRuntime = {
		pi: api,
		liveApi: api,
		runningSubagents: new Map(),
	};
	const launched = (row: TrackedRunRow) => {
		const id = `child-${row.name}`;
		// SAFETY: delivery and the child protocol read only these fields of a row.
		const record = { id, lifecycle: createLifecycle(0), ...row } as PiRunRecord;
		runtime.runningSubagents.set(id, record);
	};
	for (const row of children) launched(row);
	slot[SUBAGENT_RUNTIME_KEY] = runtime;
	try {
		subagentDoneExtension(api);
		const tool = registeredTools.find((t) => t.name === "subagent_done");
		assert.ok(tool);
		const branch: Entry[] = [];
		let shutdowns = 0;
		const ctx = {
			shutdown: () => shutdowns++,
			isIdle: () => true,
			hasPendingMessages: () => false,
			sessionManager: { getBranch: () => branch },
		};
		await run({
			branch,
			sessionFile,
			shutdowns: () => shutdowns,
			emit(name, event = {}) {
				for (const handler of eventHandlers.get(name) ?? [])
					handler(event, ctx);
			},
			launched: (name) => launched({ name }),
			returned(name) {
				const record = [...runtime.runningSubagents.values()].find(
					(row) => row.name === name,
				);
				assert.ok(record);
				const run: Parameters<
					ReturnType<typeof createDelivery>["deliverPiCompletion"]
				> = [
					// SAFETY: `launched` made this row as a run record.
					record as PiRunRecord,
					{
						name,
						task: "",
						summary: "Findings.",
						summarySource: "child",
						exitCode: 0,
						elapsed: 1,
						run: {
							handle: {
								id: record.id,
								name,
								role: "",
								harness: "pi",
								cwd: dir,
								startedAt: 0,
								sessionId: record.id,
							},
							outcome: "completed",
							exitCode: 0,
							durationMs: 1,
						},
					},
					{ id: record.id, name, prompt: "", role: "", cwd: dir },
					// SAFETY: settling an ordinary run that was not resumed reads nothing.
					{} as Parameters<
						ReturnType<typeof createDelivery>["deliverPiCompletion"]
					>[3],
				];
				createDelivery({
					runtime,
					updateWidget() {},
					startPersistentStopTimeout() {},
				}).deliverPiCompletion(...run);
			},
			reads() {
				const sent = sentMessages.shift();
				assert.ok(sent);
				branch.push({ type: "custom_message", ...sent.message });
			},
			prompts: sentUserMessages,
			async done(id) {
				const result = await tool.execute(id, {}, undefined, undefined, ctx);
				branch.push(toolResult(id, "subagent_done"));
				return result.content[0].text;
			},
			exit: () =>
				existsSync(`${sessionFile}.exit`)
					? JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8"))
					: undefined,
		});
	} finally {
		slot[SUBAGENT_RUNTIME_KEY] = previousSlot;
		for (const [key, value] of previous)
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		rmSync(dir, { recursive: true, force: true });
	}
}

/** A child that said it waits, got its child's result, worked, and wrote nothing. */
function workedWithoutReport(branch: Entry[]) {
	branch.push(
		user("Plan the change."),
		assistant(call("t1", "subagent")),
		toolResult("t1", "subagent"),
		assistant(text(WAITING)),
		childResult,
		assistant(call("t2", "bash")),
		toolResult("t2", "bash"),
	);
}

describe("subagent_done without a report since the last work", () => {
	it("asks for the report first, then closes and marks the older text", () =>
		withChild(async (child) => {
			workedWithoutReport(child.branch);
			child.branch.push(assistant(call("d1", "subagent_done")));
			const answer = await child.done("d1");
			assert.notEqual(answer, CLOSED);
			assert.match(answer, /not closed/i);
			assert.match(answer, /write (it|your final report)/i);
			assert.equal(child.exit(), undefined);
			assert.equal(child.shutdowns(), 0);

			child.branch.push(assistant(call("d2", "subagent_done")));
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done", staleReport: true });
			assert.equal(child.shutdowns(), 1);
		}));

	it("closes unmarked once the child writes the report it was asked for", () =>
		withChild(async (child) => {
			workedWithoutReport(child.branch);
			child.branch.push(assistant(call("d1", "subagent_done")));
			assert.notEqual(await child.done("d1"), CLOSED);
			child.branch.push(
				assistant(text("Final plan."), call("d2", "subagent_done")),
			);
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done" });
		}));

	it("asks when a child's result alone followed the text", () =>
		withChild(async (child) => {
			child.branch.push(
				user("Plan the change."),
				assistant(text(WAITING)),
				childResult,
				assistant(call("d1", "subagent_done")),
			);
			assert.notEqual(await child.done("d1"), CLOSED);
			assert.equal(child.exit(), undefined);
		}));

	it("asks a child that never wrote anything", () =>
		withChild(async (child) => {
			child.branch.push(
				user("Plan the change."),
				assistant(call("t1", "bash")),
				toolResult("t1", "bash"),
				assistant(call("d1", "subagent_done")),
			);
			assert.notEqual(await child.done("d1"), CLOSED);
			assert.equal(child.exit(), undefined);
		}));

	it("asks when the only work after the text runs beside the call", () =>
		withChild(async (child) => {
			child.branch.push(
				user("Plan the change."),
				assistant(text("Plan: shall I go on?")),
				user("Yes."),
				assistant(call("t1", "bash"), call("d1", "subagent_done")),
			);
			assert.notEqual(await child.done("d1"), CLOSED);
			child.branch.push(
				toolResult("t1", "bash"),
				assistant(call("d2", "subagent_done")),
			);
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done", staleReport: true });
		}));

	it("asks again in a later run, which has its own missing report", () =>
		withChild(async (child) => {
			workedWithoutReport(child.branch);
			child.branch.push(assistant(call("d1", "subagent_done")));
			await child.done("d1");
			child.branch.push(assistant(text("Still waiting.")));
			child.emit("before_agent_start");
			child.branch.push(childResult, assistant(call("d2", "subagent_done")));
			assert.notEqual(await child.done("d2"), CLOSED);
			assert.equal(child.exit(), undefined);
		}));
});

describe("subagent_done prompted by the done nudge after a refusal", () => {
	it("closes, since the nudge brings nothing new", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		return withChild(async (child) => {
			child.emit("before_agent_start");
			workedWithoutReport(child.branch);
			child.branch.push(assistant(call("d1", "subagent_done")));
			assert.notEqual(await child.done("d1"), CLOSED);
			// The run ends without the report it was asked for.
			const silent = assistant();
			child.branch.push(silent);
			child.emit("agent_end", { messages: [silent.message] });
			child.emit("agent_settled");
			t.mock.timers.tick(DONE_NUDGE_DELAY_MS);
			assert.deepEqual(child.prompts, [DONE_NUDGE_MESSAGE]);
			child.emit("before_agent_start");
			child.branch.push(
				user(DONE_NUDGE_MESSAGE),
				assistant(call("d2", "subagent_done")),
			);
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done", staleReport: true });
		});
	});
});

describe("subagent_done with the child's own subagents still running", () => {
	const running = [{ name: "research" }, { name: "review" }];

	it("says how many are still running first, then closes", () =>
		withChild(async (child) => {
			child.branch.push(
				user("Plan the change."),
				assistant(text("Final plan."), call("d1", "subagent_done")),
			);
			const answer = await child.done("d1");
			assert.match(answer, /not closed/i);
			assert.match(answer, /\b2 subagents\b.*still running/i);
			assert.equal(child.exit(), undefined);
			assert.equal(child.shutdowns(), 0);

			child.branch.push(assistant(call("d2", "subagent_done")));
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done" });
			assert.equal(child.shutdowns(), 1);
		}, running));

	it("names both things missing in one answer, so the second call closes", () =>
		withChild(async (child) => {
			workedWithoutReport(child.branch);
			child.branch.push(assistant(call("d1", "subagent_done")));
			const answer = await child.done("d1");
			assert.match(answer, /still running/i);
			assert.match(answer, /report/i);
			child.branch.push(assistant(call("d2", "subagent_done")));
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done", staleReport: true });
		}, running));

	it("keeps a report written beside the refused call and another tool", () =>
		withChild(async (child) => {
			child.branch.push(
				user("Plan the change."),
				assistant(
					text("Final plan."),
					call("t1", "todo"),
					call("d1", "subagent_done"),
				),
			);
			assert.notEqual(await child.done("d1"), CLOSED);
			child.branch.push(
				toolResult("t1", "todo"),
				assistant(call("d2", "subagent_done")),
			);
			assert.equal(await child.done("d2"), CLOSED);
			assert.deepEqual(child.exit(), { type: "done" });
		}, running));

	it("waits for a result that arrives while the child writes the call", () => {
		return withChild(
			async (child) => {
				child.branch.push(user("Plan the change."));
				child.emit("turn_start");
				// Delivery drops the row and queues the result behind this turn.
				child.returned("research");
				child.branch.push(
					assistant(text("Final plan."), call("d1", "subagent_done")),
				);
				const answer = await child.done("d1");
				assert.match(answer, /not closed/i);
				assert.match(answer, /\b1 subagent\b.*just returned/i);
				assert.equal(child.exit(), undefined);

				child.emit("turn_start");
				child.reads();
				child.branch.push(
					assistant(text("Final plan, revised."), call("d2", "subagent_done")),
				);
				assert.equal(await child.done("d2"), CLOSED);
				assert.deepEqual(child.exit(), { type: "done" });
			},
			[{ name: "research" }],
		);
	});

	it("counts a result beside a subagent launched in the same turn", () =>
		withChild(
			async (child) => {
				child.branch.push(user("Plan the change."));
				child.emit("turn_start");
				child.returned("research");
				child.launched("review");
				child.branch.push(
					assistant(
						text("Final plan."),
						call("t1", "subagent"),
						call("d1", "subagent_done"),
					),
				);
				const answer = await child.done("d1");
				assert.match(answer, /\b1 subagent\b.*still running/i);
				assert.match(answer, /\b1 subagent\b.*just returned/i);
			},
			[{ name: "research" }],
		));

	it("remembers a result as read when the session moves to another branch", () =>
		withChild(
			async (child) => {
				child.branch.push(user("Plan the change."));
				child.returned("research");
				child.reads();
				child.branch.push(assistant(text("Plan.")));
				child.emit("agent_settled");
				child.branch.splice(1);
				child.branch.push(
					assistant(text("Final plan."), call("d1", "subagent_done")),
				);
				assert.equal(await child.done("d1"), CLOSED);
				assert.deepEqual(child.exit(), { type: "done" });
			},
			[{ name: "research" }],
		));

	it("ignores persistent specialists and suppressed runs", () =>
		withChild(
			async (child) => {
				child.branch.push(
					user("Plan the change."),
					assistant(text("Final plan."), call("d1", "subagent_done")),
				);
				assert.equal(await child.done("d1"), CLOSED);
			},
			[
				{ name: "specialist", persistent: true },
				{ name: "gone", lifecycle: { delivery: "suppressed" } },
			],
		));
});

// Pi hands over one queued message per turn by default, so of two results that
// arrive during one turn the second is still queued while the child answers the
// first, and its row left the registry a turn ago.
describe("subagent_done with results still queued in Pi", () => {
	const bothEnd = [
		says(launch("research"), launch("asker")),
		says(endSubagents()),
	];

	it("asks about the one the child has not read, then closes", () =>
		liveChild(async (child) => {
			await child.prompt("Plan the change.", [
				...bothEnd,
				says(saying("Final plan."), done()),
				says(saying("Final plan, revised."), done()),
				says(),
			]);
			const [first, answer, second, closed, ...rest] = child.seen();
			assert.deepEqual([first, second].sort(), ["ping", "result"]);
			assert.match(answer, /not closed/i);
			assert.match(answer, /\b1 subagent\b.*just returned/i);
			assert.doesNotMatch(answer, /still running|no report/i);
			assert.equal(closed, CLOSED);
			assert.deepEqual(rest, []);
			assert.deepEqual(child.exit(), { type: "done" });
			assert.equal(child.shutdowns(), 1);
		}));

	it("closes on the repeated call though one is still queued", () =>
		liveChild(async (child) => {
			await child.prompt("Plan the change.", [
				says(launch("research"), launch("review"), launch("test")),
				says(endSubagents()),
				says(saying("Final plan."), done()),
				says(saying("Final plan, revised."), done()),
				says(),
			]);
			const [first, answer, ...rest] = child.seen();
			assert.equal(first, "result");
			assert.match(answer, /\b2 subagents\b.*just returned/i);
			assert.deepEqual(rest, ["result", CLOSED, "result"]);
			assert.deepEqual(child.exit(), { type: "done" });
		}));

	it("closes on the first call once the child has read both", () =>
		liveChild(async (child) => {
			await child.prompt("Plan the change.", [
				...bothEnd,
				says(endSubagents()),
				says(saying("Final plan."), done()),
				says(),
			]);
			const seen = child.seen();
			assert.deepEqual(seen.slice(0, 2).sort(), ["ping", "result"]);
			assert.deepEqual(seen.slice(2), [CLOSED]);
			assert.deepEqual(child.exit(), { type: "done" });
		}));

	it("does not wait for one that an aborted run dropped", () =>
		liveChild(async (child) => {
			await child.prompt("Plan the change.", [
				...bothEnd,
				() => {
					child.escape();
					return says(saying("Cut off."));
				},
			]);
			assert.equal(child.seen().length, 1);
			await child.prompt("Close it now.", [
				says(saying("Final plan."), done()),
				says(),
			]);
			assert.deepEqual(child.seen().slice(1), [CLOSED]);
			assert.deepEqual(child.exit(), { type: "done" });
		}));
});

describe("subagent_done closes on the first call", () => {
	const cases: [string, Entry[]][] = [
		[
			"when the report follows the last work",
			[
				assistant(call("t1", "bash")),
				toolResult("t1", "bash"),
				assistant(text("Final plan.")),
				user("Looks good, close it."),
				assistant(call("d1", "subagent_done")),
			],
		],
		[
			"when the done nudge asks for the call without more text",
			[
				assistant(call("t1", "bash")),
				toolResult("t1", "bash"),
				assistant(text("Final plan.")),
				user(DONE_NUDGE_MESSAGE),
				{
					type: "custom_message",
					customType: "memory-context",
					content: "context",
					display: false,
				},
				assistant(call("d1", "subagent_done")),
			],
		],
		[
			"when the report shares a message with the call and another tool",
			[
				assistant(
					text("Final plan."),
					call("t1", "todo"),
					call("d1", "subagent_done"),
				),
				toolResult("t1", "todo"),
			],
		],
	];
	for (const [name, entries] of cases)
		it(name, () =>
			withChild(async (child) => {
				child.branch.push(user("Plan the change."), ...entries);
				assert.equal(await child.done("d1"), CLOSED);
				assert.deepEqual(child.exit(), { type: "done" });
				assert.equal(child.shutdowns(), 1);
			}),
		);
});

describe("the parent's result for a child that wrote no final report", () => {
	async function deliver(exit: { type: "done"; staleReport?: boolean }) {
		let content = "";
		await fixture(async (f) => {
			const { api, sentMessages } = createMockExtensionApi();
			f.options.hooks.onSettled = (...args) => {
				f.settled.push(args[1]);
				return createDelivery({
					runtime: {
						pi: api,
						liveApi: api,
						runningSubagents: new Map(),
						session: f.session,
					},
					updateWidget() {},
					startPersistentStopTimeout() {},
				}).deliverPiCompletion(...args);
			};
			f.options.hooks.onSpawned = (record) => {
				f.complete(record, exit);
				appendFileSync(
					record.sessionFile,
					`${JSON.stringify(assistant(text(WAITING)))}\n`,
				);
			};
			const input = f.input();
			const handle = await f.session.spawnPi(input);
			await f.session.supervise(handle, input.task);
			assert.equal(f.settled[0]!.summary, WAITING);
			assert.equal(f.settled[0]!.summarySource, "child");
			assert.equal(sentMessages[0].message.customType, "subagent_result");
			content = sentMessages[0].message.content;
		});
		return content;
	}

	it("marks older text as not the final report, outside the child's own block", async () => {
		const content = await deliver({ type: "done", staleReport: true });
		const mark = content.search(/no final report/i);
		assert.ok(mark >= 0, content);
		assert.ok(mark < content.indexOf(WAITING));
		assert.match(content, /^Sub-agent "child" completed \(/);
	});

	it("leaves an ordinary report unmarked", async () => {
		assert.doesNotMatch(await deliver({ type: "done" }), /no final report/i);
	});
});
