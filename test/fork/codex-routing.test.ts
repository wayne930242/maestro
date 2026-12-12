import assert from "node:assert/strict";
import { it } from "node:test";
import {
	assertSingleHarness,
	isCodexModelRef,
	resolveRuntimePlan,
	resolveRuntimePlans,
	usedRuntimeModel,
	type ModelRegistryAdapter,
	type ParentRuntime,
} from "../../maestro/core/routing.ts";

const parent: ParentRuntime = {
	provider: "anthropic",
	modelId: "opus",
	thinking: "high",
};
// A pi registry that knows nothing about codex: Codex owns its model list.
const registry: ModelRegistryAdapter = {
	find: (provider, id) =>
		provider === "anthropic" ? { provider, id, reasoning: true } : undefined,
	available: () => [{ provider: "anthropic", id: "opus", reasoning: true }],
	hasConfiguredAuth: () => true,
	supportedThinkingLevels: () => ["off", "low", "medium", "high"],
	clampThinkingLevel: (_model, level) => level,
	scope: ["anthropic/opus"],
};

it("resolves a codex/<model> ref without the pi registry or its model scope", () => {
	const plan = resolveRuntimePlan(
		{ model: "codex/gpt-6.3-astra" },
		{},
		parent,
		registry,
	);
	assert.equal(plan.provider, "codex");
	assert.equal(plan.modelId, "gpt-6.3-astra");
	assert.equal(plan.model, "codex/gpt-6.3-astra");
	assert.equal(plan.requestedModel, "codex/gpt-6.3-astra");
	assert.equal(plan.modelSource, "request");
	// `codex exec -m` runs the named model or fails: the request is the model used.
	assert.equal(usedRuntimeModel(plan), "codex/gpt-6.3-astra");
	assert.equal(isCodexModelRef(plan.model), true);
	assert.equal(isCodexModelRef("openai-codex/gpt-6.3-astra"), false);
	assert.equal(isCodexModelRef("codex"), false);
});

it("refuses a fallback list that mixes codex with pi or agy models", () => {
	assert.throws(
		() =>
			resolveRuntimePlans(
				{ model: "codex/gpt-6.3-astra, anthropic/opus" },
				{},
				parent,
				registry,
			),
		{ name: "RuntimeResolutionError", message: /mixes codex and pi models/ },
	);
	assert.throws(
		() =>
			resolveRuntimePlans(
				{ model: "agy/gemini-pro, codex/gpt-6.3-astra" },
				{},
				parent,
				registry,
			),
		/mixes agy and codex models: agy\/gemini-pro, codex\/gpt-6.3-astra/,
	);
	const codexOnly = resolveRuntimePlans(
		{ model: "codex/a, codex/b" },
		{},
		parent,
		registry,
	);
	assert.deepEqual(
		codexOnly.map((plan) => plan.model),
		["codex/a", "codex/b"],
	);
	assert.throws(
		() =>
			assertSingleHarness([
				codexOnly[0],
				{ provider: "anthropic", model: "anthropic/opus" },
			]),
		/mixes codex and pi models: codex\/a, anthropic\/opus/,
	);
});
