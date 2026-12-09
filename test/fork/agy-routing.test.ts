import assert from "node:assert/strict";
import { it } from "node:test";
import {
	agyEffort,
	assertSingleHarness,
	isAgyModelRef,
	resolveRuntimePlan,
	resolveRuntimePlans,
	type ModelRegistryAdapter,
	type ParentRuntime,
} from "../../maestro/core/routing.ts";

const parent: ParentRuntime = {
	provider: "anthropic",
	modelId: "opus",
	thinking: "high",
};
// A pi registry that knows nothing about agy: agy owns its own model list.
const registry: ModelRegistryAdapter = {
	find: (provider, id) =>
		provider === "anthropic" ? { provider, id, reasoning: true } : undefined,
	available: () => [{ provider: "anthropic", id: "opus", reasoning: true }],
	hasConfiguredAuth: () => true,
	supportedThinkingLevels: () => ["off", "low", "medium", "high"],
	clampThinkingLevel: (_model, level) => level,
	scope: ["anthropic/opus"],
};

it("resolves an agy/<model> ref without the pi registry or its model scope", () => {
	const plan = resolveRuntimePlan(
		{ model: "agy/Gemini 3.8 Flash (Medium)" },
		{},
		parent,
		registry,
	);
	assert.equal(plan.provider, "agy");
	assert.equal(plan.modelId, "Gemini 3.8 Flash (Medium)");
	assert.equal(plan.model, "agy/Gemini 3.8 Flash (Medium)");
	assert.equal(plan.modelSource, "request");
	// Inherited thinking is recorded but never becomes an agy effort.
	assert.equal(plan.thinking, "high");
	assert.equal(plan.thinkingSource, "parent");
	assert.equal(agyEffort(plan), undefined);
	assert.equal(isAgyModelRef(plan.model), true);
	assert.equal(isAgyModelRef("anthropic/opus"), false);
	assert.equal(isAgyModelRef("agy"), false);
});

it("maps an explicit thinking level to agy's effort", () => {
	const plan = resolveRuntimePlan(
		{ model: "agy/gemini-pro", thinking: "off" },
		{},
		parent,
		registry,
	);
	assert.equal(plan.thinkingSource, "request");
	assert.equal(agyEffort(plan), "none");
	assert.equal(
		agyEffort(
			resolveRuntimePlan(
				{},
				{ model: "agy/m", thinking: "max" },
				parent,
				registry,
			),
		),
		"max",
	);
	assert.equal(
		agyEffort(
			resolveRuntimePlan(
				{ model: "agy/m", thinking: "minimal" },
				{},
				parent,
				registry,
			),
		),
		"low",
	);
});

it("refuses a fallback list that mixes agy and pi models", () => {
	assert.throws(
		() =>
			resolveRuntimePlans(
				{ model: "agy/gemini-pro, anthropic/opus" },
				{},
				parent,
				registry,
			),
		{ name: "RuntimeResolutionError", message: /mixes agy and pi models/ },
	);
	const agyOnly = resolveRuntimePlans(
		{ model: "agy/a, agy/b" },
		{},
		parent,
		registry,
	);
	assert.deepEqual(
		agyOnly.map((plan) => plan.model),
		["agy/a", "agy/b"],
	);
	assert.throws(
		() =>
			assertSingleHarness([
				agyOnly[0],
				{ provider: "anthropic", model: "anthropic/opus" },
			]),
		/mixes agy and pi models: agy\/a, anthropic\/opus/,
	);
	assertSingleHarness([]);
});
