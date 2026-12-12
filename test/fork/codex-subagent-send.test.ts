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

// A codex child runs `codex exec`, which takes no input while it runs:
// subagent_send reaches its adapter, which refuses with the reason, instead
// of taking the persistent-specialist route.

function row(id: string, name: string): RunningSubagent {
	return {
		harness: "codex",
		id,
		name,
		task: "t",
		surface: `pane-${id}`,
		startTime: 0,
		sessionFile: `/runs/${id}.codex.json`,
		lifecycle: createLifecycle(0),
		interactive: false,
		runtimePlan: undefined,
	};
}

test("subagent_send to a codex child returns the adapter's refusal", async () => {
	const { api, registeredTools } = createMockExtensionApi();
	const persistentCalls: unknown[] = [];
	const sent: string[] = [];
	const session: Partial<PiRunSession> = {
		getControlTaskId: (id: string) => `control-${id}`,
		async send(id: string) {
			sent.push(id);
			throw new Error(
				'codex child "Media tester" runs codex exec, which takes no messages while it runs; nothing was sent.',
			);
		},
	};
	const runtime: SubagentRuntime = {
		runningSubagents: new Map([["c1", row("c1", "Media tester")]]),
		// SAFETY: the tool under test calls only getControlTaskId and send.
		session: session as PiRunSession,
	};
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
	const refused = await tool.execute("call", {
		name: "Media tester",
		message: "Also check audio.",
	});
	assert.deepEqual(sent, ["control-c1"]);
	assert.match(refused.content[0].text, /takes no messages while it runs/);
	assert.match(refused.details.error, /nothing was sent/);
	assert.deepEqual(persistentCalls, []);
});
