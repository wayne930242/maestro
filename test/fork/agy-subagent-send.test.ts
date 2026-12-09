import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerControlTools } from "../../pi-extension/subagents/control-tools.ts";
import type {
	RunningSubagent,
	SubagentRuntime,
} from "../../pi-extension/subagents/state.ts";
import type { PiRunSession } from "../../maestro/runtime/index.ts";
import { createLifecycle } from "../../maestro/core/lifecycle.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";

// Boss 12/09: the main keeps its usual tools; when the target is an agy child
// the same message goes through Herdr. subagent_send is one of those tools.

function row(id: string, name: string, harness?: "agy"): RunningSubagent {
	return {
		...(harness && { harness }),
		id,
		name,
		task: "t",
		surface: `pane-${id}`,
		startTime: 0,
		sessionFile: `/runs/${id}`,
		lifecycle: createLifecycle(0),
		interactive: true,
		runtimePlan: undefined,
	};
}

function sendTool(session: Partial<PiRunSession>, rows: RunningSubagent[]) {
	const { api, registeredTools } = createMockExtensionApi();
	const runtime: SubagentRuntime = {
		runningSubagents: new Map(rows.map((r) => [r.id, r])),
		// SAFETY: the tool under test calls only getControlTaskId and send.
		session: session as PiRunSession,
	};
	const persistentCalls: unknown[] = [];
	registerControlTools(api, {
		shouldRegister: (name) => name === "subagent_send",
		runtime,
		supervisionConfig: { forcePolling: false, hangWarningMinutes: 0 },
		resolvePersistentTarget(params) {
			persistentCalls.push(params);
			return { error: "is not persistent" };
		},
		handleSubagentInterrupt: async () => ({ content: [], details: {} }),
		handleSubagentCancel: async () => ({ content: [], details: {} }),
		formatLivePersistentSpecialists: () => [],
	});
	const tool = registeredTools.find(
		(candidate: { name: string }) => candidate.name === "subagent_send",
	);
	return { tool, persistentCalls };
}

test("subagent_send to an agy child goes through the session's Herdr send", async () => {
	const sent: [string, string][] = [];
	const { tool, persistentCalls } = sendTool(
		{
			getControlTaskId: (id) => `control-${id}`,
			async send(id, text) {
				sent.push([id, text]);
			},
		},
		[row("a1", "Agy worker", "agy"), row("p1", "Pi worker")],
	);
	const byName = await tool.execute("call", {
		name: "Agy worker",
		message: "Also run lint.",
	});
	assert.deepEqual(sent, [["control-a1", "Also run lint."]]);
	assert.match(
		byName.content[0].text,
		/Message sent to agy child "Agy worker" through Herdr\./,
	);
	assert.deepEqual(byName.details, {
		id: "a1",
		name: "Agy worker",
		transport: "herdr",
	});
	await tool.execute("call", { id: "a1", message: "And format." });
	assert.deepEqual(sent.at(-1), ["control-a1", "And format."]);
	assert.deepEqual(persistentCalls, []);
	// A Pi child keeps the persistent route and its refusal.
	const pi = await tool.execute("call", { name: "Pi worker", message: "x" });
	assert.equal(pi.content[0].text, "is not persistent");
	assert.equal(persistentCalls.length, 1);
	// By id too: a Pi child never takes the Herdr route.
	const byId = await tool.execute("call", { id: "p1", message: "y" });
	assert.equal(byId.content[0].text, "is not persistent");
	assert.deepEqual(persistentCalls.at(-1), { id: "p1", message: "y" });
	assert.equal(sent.length, 2);
});

test("subagent_send reports why an agy child took no message", async () => {
	const { tool } = sendTool(
		{
			getControlTaskId: () => "control",
			async send() {
				throw new Error('agy child "Agy worker" is waiting on its own prompt');
			},
		},
		[row("a1", "Agy worker", "agy")],
	);
	const refused = await tool.execute("call", { id: "a1", message: "go" });
	assert.match(refused.content[0].text, /waiting on its own prompt/);
	assert.match(refused.details.error, /waiting on its own prompt/);
	const { tool: orphan } = sendTool({ getControlTaskId: () => undefined }, [
		row("a1", "Agy worker", "agy"),
	]);
	const none = await orphan.execute("call", { id: "a1", message: "go" });
	assert.match(none.content[0].text, /has no live owner in this session/);
});
