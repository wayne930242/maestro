import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { it } from "node:test";
import type { ModelRegistryAdapter } from "../../maestro/core/routing.ts";
import { usingFixture } from "./pi-harness-adapter-fixture.ts";

it("filters a stale scope on spawn and rechecks it on resume", async () =>
	usingFixture(async (f) => {
		const registry: ModelRegistryAdapter = f.modelRegistry;
		registry.scope = ["fake/gone", "fake/test", "fake/revoked", "fake/other"];
		registry.find = (provider, id) =>
			id === "gone" ? undefined : { provider, id, reasoning: true };
		registry.hasConfiguredAuth = ({ id }) => id !== "revoked";
		const commands: string[] = [];
		f.operations.runScript = (_surface, command, options) => {
			commands.push(command);
			return options.scriptPath;
		};
		const h = await f.adapter.spawn(f.options);
		assert.ok(commands[0].includes("--models 'fake/test,fake/other'"));
		assert.ok(
			commands[0].includes(
				`PI_SUBAGENT_MODEL_SCOPE='["fake/test","fake/other"]'`,
			),
		);
		writeFileSync(
			h.sessionId,
			[
				{ type: "session", version: 3, id: h.id, cwd: f.root },
				{
					type: "model_change",
					id: "m1",
					parentId: null,
					provider: "fake",
					modelId: "test",
				},
			]
				.map((row) => JSON.stringify(row))
				.join("\n") + "\n",
		);
		await f.adapter.kill(h);
		registry.hasConfiguredAuth = () => false;
		await assert.rejects(
			f.adapter.resume({ name: "resumed", sessionId: h.sessionId }),
			/no scoped model is still registered with configured authentication$/,
		);
		assert.equal(commands.length, 1);
	}));
