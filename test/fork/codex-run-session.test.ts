import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ResolvedRuntimePlan } from "../../maestro/core/routing.ts";
import type { PiLaunchInput } from "../../maestro/runtime/pi-run-session-types.ts";
import { createDefaultRunSession } from "../../maestro/runtime/pi-run-session.ts";
import { createDelivery } from "../../pi-extension/subagents/delivery.ts";
import type {
	SubagentPingDetails,
	SubagentResultDetails,
} from "../../pi-extension/subagents/presentation.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";
import { codexWorld, question } from "./codex-fixture.ts";
import { fixture } from "./pi-run-session-fixture.ts";

// A subagent whose model is codex/<model> runs `codex exec` in a Herdr pane, and
// its result reaches the parent as the same subagent_result / subagent_ping.

type Fixture = Parameters<Parameters<typeof fixture>[0]>[0];

const codexPlan: ResolvedRuntimePlan = {
	provider: "codex",
	modelId: "gpt-6.3-astra",
	model: "codex/gpt-6.3-astra",
	thinking: "high",
	modelSource: "request",
	thinkingSource: "parent",
	requestedModel: "codex/gpt-6.3-astra",
};

function codexRuns(f: Fixture) {
	const world = codexWorld();
	f.options.codexCommand = join(world.bin, "codex");
	let env: NodeJS.ProcessEnv = {};
	const finished: Promise<unknown>[] = [];
	const runScript = f.operations.runScript;
	f.operations.runScript = (surface, command, options) => {
		if (command.includes("MAESTRO_CODEX_RUN="))
			finished.push(world.run(command, env));
		return runScript(surface, command, options);
	};
	// A scoped Pi session: codex models are outside Pi's model scope.
	const snapshot = f.options.getLaunchSnapshot;
	f.options.getLaunchSnapshot = () => {
		const live = snapshot();
		return {
			...live,
			modelRegistry: { ...live.modelRegistry, scope: ["test/one"] },
		};
	};
	const { api, sentMessages } = createMockExtensionApi();
	f.options.hooks.onSettled = createDelivery({
		runtime: {
			pi: api,
			liveApi: api,
			runningSubagents: new Map(),
			session: f.session,
		},
		updateWidget() {},
		startPersistentStopTimeout() {},
	}).deliverPiCompletion;
	const sent: {
		message: {
			customType: string;
			content: string;
			details: SubagentResultDetails & SubagentPingDetails;
		};
	}[] = sentMessages;
	return {
		world,
		sent,
		env(next: NodeJS.ProcessEnv) {
			env = next;
		},
		input(id = "codex"): PiLaunchInput {
			const input = f.input(id);
			return { ...input, plans: [codexPlan] };
		},
		async close() {
			await Promise.all(finished);
			rmSync(world.root, { recursive: true, force: true });
		},
	};
}

test("a codex/<model> run delivers Codex's last message as the child's result", () =>
	fixture(async (f) => {
		const codex = codexRuns(f);
		try {
			codex.env({ FAKE_CODEX_REPLY: "Red square; beep at 2.50 s." });
			const input = codex.input();
			const handle = await f.session.spawnPi(input);
			assert.equal(handle.harness, "codex");
			const record = f.latest()!;
			assert.equal(record.harness, "codex");
			assert.match(
				f.commands[0],
				/\/codex' exec --json --skip-git-repo-check -m 'gpt-6.3-astra' -s 'read-only' /,
			);
			await f.session.supervise(handle, input.task);
			assert.equal(codex.sent.length, 1);
			const { customType, details, content } = codex.sent[0].message;
			assert.equal(customType, "subagent_result");
			assert.match(content, /Red square; beep at 2\.50 s\./);
			assert.equal(details.exitCode, 0);
			assert.match(details.sessionFile ?? "", /\.codex\.json$/);
			assert.equal(details.runtimePlan?.model, "codex/gpt-6.3-astra");
			assert.deepEqual(
				details.attempts?.map((a) => a.model),
				["codex/gpt-6.3-astra"],
			);
		} finally {
			await codex.close();
		}
	}));

test("a question asks the parent; resume carries the answer to the same Codex session", () =>
	fixture(async (f) => {
		const codex = codexRuns(f);
		try {
			codex.env({
				FAKE_CODEX_REPLY: question("Which clip? I recommend B."),
				FAKE_CODEX_THREAD: "thread-9",
			});
			const input = codex.input();
			const handle = await f.session.spawnPi(input);
			await f.session.supervise(handle, input.task);
			const ping = codex.sent[0].message;
			assert.equal(ping.customType, "subagent_ping");
			assert.equal(ping.details.message, "Which clip? I recommend B.");
			assert.match(ping.details.sessionFile, /\.codex\.json$/);
			codex.env({ FAKE_CODEX_REPLY: "Checked B." });
			const resumed = await f.session.resumePi({
				taskId: "resume",
				name: "child",
				sessionPath: ping.details.sessionFile,
				message: "B.",
			});
			assert.equal(resumed.harness, "codex");
			assert.match(f.commands[1], / exec resume .* 'thread-9' - < /);
			await f.session.supervise(resumed, f.session.getTask("resume")!);
			const result = codex.sent[1].message;
			assert.equal(result.customType, "subagent_result");
			assert.match(result.content, /Checked B\./);
			assert.equal(result.details.sessionFile, resumed.sessionId);
		} finally {
			await codex.close();
		}
	}));

test("adoption resumes a codex run file on the original kernel", () =>
	fixture(async (f) => {
		const codex = codexRuns(f);
		try {
			codex.env({ FAKE_CODEX_REPLY: question("Continue?") });
			const input = codex.input();
			const first = await f.session.spawnPi(input);
			await f.session.supervise(first, input.task);
			const adopted = createDefaultRunSession(f.options, f.session);
			codex.env({ FAKE_CODEX_REPLY: "Continued." });
			const h = await adopted.resumePi({
				name: "again",
				taskId: "after-reload",
				sessionPath: first.sessionId,
				message: "Yes",
			});
			assert.equal(h.harness, "codex");
			await adopted.supervise(h, f.session.getTask("after-reload")!);
			assert.match(codex.sent[1].message.content, /Continued\./);
		} finally {
			await codex.close();
		}
	}));

test("a message to a running codex child is refused with the reason", () =>
	fixture(async (f) => {
		const codex = codexRuns(f);
		try {
			codex.env({ FAKE_CODEX_SLEEP_MS: "3000" });
			const input = codex.input();
			const handle = await f.session.spawnPi(input);
			void f.session.supervise(handle, input.task);
			await assert.rejects(
				f.session.send(input.task.id, "Also check audio."),
				/takes no messages while it runs; nothing was sent/,
			);
			assert.deepEqual(f.provider.commands(handle.surfaceId!), []);
			const progress = f.session.inspectProgress(input.task.id);
			assert.equal(progress.classification, "generic-no-progress");
			const cancel = await f.session.cancel(input.task.id);
			assert.equal(cancel.status, "confirmed");
		} finally {
			await codex.close();
		}
	}));

test("a run cannot fall back between codex and Pi models", () =>
	fixture(async (f) => {
		const codex = codexRuns(f);
		try {
			const input = codex.input();
			input.plans = [codexPlan, f.input().plans[0]];
			await assert.rejects(
				f.session.spawnPi(input),
				/mixes codex and pi models: codex\/gpt-6.3-astra, test\/one/,
			);
			assert.deepEqual(f.provider.listSurfaces(), []);
			assert.deepEqual(f.commands, []);
		} finally {
			await codex.close();
		}
	}));
