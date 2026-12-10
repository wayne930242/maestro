import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { ResolvedRuntimePlan } from "../../maestro/core/routing.ts";
import type { PiLaunchInput } from "../../maestro/runtime/pi-run-session-types.ts";
import { createDefaultRunSession } from "../../maestro/runtime/pi-run-session.ts";
import { readSubagentSessionPolicy } from "../../maestro/adapters/pi/session.ts";
import { createDelivery } from "../../pi-extension/subagents/delivery.ts";
import type {
	SubagentPingDetails,
	SubagentResultDetails,
} from "../../pi-extension/subagents/presentation.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";
import { agyWorld, question, report } from "./agy-fixture.ts";
import { fixture } from "./pi-run-session-fixture.ts";

// A subagent whose model is agy/<model> runs native agy in a Herdr pane, and its
// result reaches the parent as the same subagent_result / subagent_ping message.

type Fixture = Parameters<Parameters<typeof fixture>[0]>[0];

const agyPlan: ResolvedRuntimePlan = {
	provider: "agy",
	modelId: "gemini-pro",
	model: "agy/gemini-pro",
	thinking: "high",
	modelSource: "request",
	thinkingSource: "parent",
	requestedModel: "agy/gemini-pro",
};

function agyRuns(f: Fixture) {
	const world = agyWorld();
	f.options.agyCommand = join(world.bin, "agy");
	let env: NodeJS.ProcessEnv = {};
	const finished: Promise<unknown>[] = [];
	const runScript = f.operations.runScript;
	f.operations.runScript = (surface, command, options) => {
		if (command.includes("MAESTRO_AGY_RUN="))
			finished.push(world.run(command, env));
		return runScript(surface, command, options);
	};
	// A scoped Pi session: agy models are outside Pi's model scope.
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
		input(id = "agy"): PiLaunchInput {
			const input = f.input(id);
			return { ...input, plans: [agyPlan] };
		},
		async close() {
			await Promise.all(finished);
			rmSync(world.root, { recursive: true, force: true });
		},
	};
}

test("an agy/<model> run delivers its report block as the child's result", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			agy.env({ FAKE_AGY_REPLY: report("Implemented; tests green.") });
			const input = agy.input();
			const handle = await f.session.spawnPi(input);
			assert.equal(handle.harness, "agy");
			const record = f.latest()!;
			assert.equal(record.harness, "agy");
			assert.equal(f.session.getRecord(input.task.id), record);
			assert.match(
				f.commands[0],
				/\/agy' --settings '[^']+"model":"Gemini Pro"\}' -i .* --model 'gemini-pro';/,
			);
			await f.session.supervise(handle, input.task);
			assert.equal(agy.sent.length, 1);
			const { customType, details, content } = agy.sent[0].message;
			assert.equal(customType, "subagent_result");
			assert.match(content, /Implemented; tests green\./);
			assert.equal(details.id, handle.id);
			assert.equal(details.exitCode, 0);
			assert.match(details.sessionFile ?? "", /\.agy\.json$/);
			assert.equal(details.runtimePlan?.model, "agy/gemini-pro");
			assert.equal(details.runtimePlan?.observed?.model, "agy/fake-agy-model");
			assert.match(content, /Model used: agy\/fake-agy-model/);
			assert.match(content, /Runtime warning: .*gemini-pro.*fake-agy-model/);
			assert.deepEqual(
				details.attempts?.map((a) => a.model),
				["agy/fake-agy-model"],
			);
		} finally {
			await agy.close();
		}
	}));

test("a question block asks the parent; resume carries the answer to the same conversation", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			agy.env({
				FAKE_AGY_REPLY: question("Rename or keep? I recommend keep."),
			});
			const input = agy.input();
			const handle = await f.session.spawnPi(input);
			await f.session.supervise(handle, input.task);
			const ping = agy.sent[0].message;
			assert.equal(ping.customType, "subagent_ping");
			assert.equal(ping.details.message, "Rename or keep? I recommend keep.");
			assert.match(ping.details.sessionFile, /\.agy\.json$/);
			agy.env({ FAKE_AGY_REPLY: report("Kept it.") });
			const resumed = await f.session.resumePi({
				taskId: "resume",
				name: "child",
				sessionPath: ping.details.sessionFile,
				message: "Keep it.",
			});
			assert.equal(resumed.harness, "agy");
			assert.match(f.commands[1], /--conversation 'conv-\d+' -i /);
			await f.session.supervise(resumed, f.session.getTask("resume")!);
			const result = agy.sent[1].message;
			assert.equal(result.customType, "subagent_result");
			assert.match(result.content, /Kept it\./);
			assert.equal(result.details.sessionFile, resumed.sessionId);
		} finally {
			await agy.close();
		}
	}));

test("adoption resumes an agy file with the new adapter on the original kernel", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			agy.env({ FAKE_AGY_REPLY: question("Continue?") });
			const input = agy.input();
			const first = await f.session.spawnPi(input);
			await f.session.supervise(first, input.task);
			// Pre-agy owners delegated every resume to Pi's policy reader.
			const key = Symbol.for("pi-herdr-agents/PiRunSession-owner");
			// SAFETY: this fixture constructs its facade through createDefaultRunSession,
			// which installs this owner symbol and resume closure on every facade.
			const owner = (
				f.session as typeof f.session & {
					[key]: Pick<typeof f.session, "resumePi">;
				}
			)[key];
			owner.resumePi = async ({ sessionPath }: { sessionPath: string }) => {
				readSubagentSessionPolicy(sessionPath);
				throw new Error("expected a Pi session");
			};
			const adopted = createDefaultRunSession(f.options, f.session);
			agy.env({ FAKE_AGY_REPLY: report("Continued.") });
			const h = await adopted.resumePi({
				name: "again",
				taskId: "after-reload",
				sessionPath: first.sessionId,
				message: "Yes",
			});
			assert.equal(h.harness, "agy");
			assert.equal(f.session.getControlTaskId(h.id), "after-reload");
			await adopted.supervise(h, f.session.getTask("after-reload")!);
			assert.match(agy.sent[1].message.content, /Continued\./);
			assert.equal(f.session.getControlTaskId(h.id), undefined);
		} finally {
			await agy.close();
		}
	}));

test("a failed resume after reload preserves the adapter's reason", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			const input = agy.input();
			const first = await f.session.spawnPi(input);
			await f.session.supervise(first, input.task);
			const adopted = createDefaultRunSession(f.options, f.session);
			await assert.rejects(
				adopted.resumePi({
					name: "again",
					taskId: "resume-error",
					sessionPath: first.sessionId,
					message: "",
				}),
				{
					message:
						"An agy resume needs a message: agy started without one waits for input and never ends the run.",
				},
			);
			assert.equal(adopted.getTask("resume-error"), undefined);
		} finally {
			await agy.close();
		}
	}));

test("missing transcript model never substitutes the requested model", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			agy.env({ FAKE_AGY_MODEL: "" });
			const input = agy.input();
			const handle = await f.session.spawnPi(input);
			await f.session.supervise(handle, input.task);
			const msg = agy.sent[0].message;
			assert.doesNotMatch(msg.content, /Model used:/);
			assert.equal(msg.details.attempts?.[0].model, undefined);
		} finally {
			await agy.close();
		}
	}));

test("a message to a running agy child goes through Herdr into its pane", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			agy.env({ FAKE_AGY_HOOK: "" });
			const input = agy.input();
			const handle = await f.session.spawnPi(input);
			void f.session.supervise(handle, input.task);
			await f.session.send(input.task.id, "Also run lint.\nThen report.");
			assert.deepEqual(f.provider.commands(handle.surfaceId!), [
				"Parent: Also run lint. Then report.",
			]);
			const progress = f.session.inspectProgress(input.task.id);
			assert.equal(progress.classification, "generic-no-progress");
			assert.ok(Number.isFinite(progress.updatedAt));
			const cancel = await f.session.cancel(input.task.id);
			assert.equal(cancel.status, "confirmed");
			assert.equal(
				(await f.provider.inspectSurface(handle.surfaceId!)).kind,
				"missing",
			);
		} finally {
			await agy.close();
		}
	}));

test("a run cannot fall back between agy and Pi models", () =>
	fixture(async (f) => {
		const agy = agyRuns(f);
		try {
			const input = agy.input();
			input.plans = [agyPlan, f.input().plans[0]];
			await assert.rejects(
				f.session.spawnPi(input),
				/mixes agy and pi models: agy\/gemini-pro, test\/one/,
			);
			assert.deepEqual(f.provider.listSurfaces(), []);
			assert.deepEqual(f.commands, []);
		} finally {
			await agy.close();
		}
	}));
