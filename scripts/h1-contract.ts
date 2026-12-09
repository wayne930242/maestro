import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * H1's archived host contract plus the fork's reviewed deltas to it
 * (provenance/fork-h1-contract-deltas.json). test:package checks the installed
 * factory against it; a unit test checks the source factory, so a schema
 * change without its recorded delta fails before a release is tagged.
 */

/** JSON as parsed from the archived contract and the fork's delta list. */
type Json = string | number | boolean | null | Json[] | JsonObject;
interface JsonObject {
	[key: string]: Json;
}

/** What scripts/capture-pi-factory.ts records for one scope. */
interface CapturedScope {
	testSurface: unknown;
	commands: unknown;
	events: unknown;
	renderers: unknown;
	tools: { name: string; renderCall?: unknown; renderResult?: unknown }[];
}

function isJsonObject(value: Json | undefined): value is JsonObject {
	return value instanceof Object && !Array.isArray(value);
}

/**
 * weihung fork: one reviewed difference between H1's archived contract and the
 * fork's registrations. `replace` swaps exactly one occurrence of `from` in the
 * string at `path`; `add` sets the key `path` ends with, absent from H1.
 */
export interface ForkContractDelta {
	scopes: ("parent" | "child")[];
	tool: string;
	path: string[];
	op: "replace" | "add";
	from?: string;
	to?: string;
	value?: Json;
	reason: string;
}

/**
 * Apply the fork's documented tool-schema deltas to a copy of H1's pinned
 * tools for one scope. Every delta must apply exactly as recorded (a stale or
 * mismatched record fails), and anything it does not name stays H1's pin.
 */
export function withForkDeltas(
	tools: JsonObject[],
	scope: "parent" | "child",
	deltas: ForkContractDelta[],
): JsonObject[] {
	const patched = structuredClone(tools);
	for (const delta of deltas.filter((entry) => entry.scopes.includes(scope))) {
		const label = `${scope} ${delta.tool} ${delta.path.join(".")}`;
		let node: Json | undefined = patched.find(
			(tool) => tool.name === delta.tool,
		);
		for (const key of delta.path.slice(0, -1))
			node = Array.isArray(node)
				? node[Number(key)]
				: isJsonObject(node)
					? node[key]
					: undefined;
		const key = delta.path.at(-1);
		assert(
			isJsonObject(node) && key !== undefined,
			`Fork delta path is absent from H1: ${label}`,
		);
		if (delta.op === "add") {
			assert(!(key in node), `Fork delta adds an H1 key: ${label}`);
			assert(delta.value !== undefined, `Fork delta adds no value: ${label}`);
			node[key] = delta.value;
			continue;
		}
		assert.equal(delta.op, "replace", `Unknown fork delta op: ${label}`);
		const { from, to } = delta;
		const text = String(node[key]);
		assert(
			node[key] === text && from && to !== undefined,
			`Fork delta replaces no string: ${label}`,
		);
		assert.equal(
			text.split(from).length,
			2,
			`Fork delta text must occur once in H1: ${label}`,
		);
		node[key] = text.replace(from, () => to);
	}
	return patched;
}

function readJson(file: string, what: string) {
	try {
		return JSON.parse(readFileSync(file, "utf8"));
	} catch (cause) {
		throw new Error(`Invalid JSON from ${what}`, { cause });
	}
}

/**
 * The captured parent and child/deny-tool scopes equal H1's pinned contract
 * plus the fork's recorded deltas: one registration each, host renderers only
 * through the hook.
 */
export function assertH1Contract(
	scopes: Record<"parent" | "child", CapturedScope>,
	root: string,
): void {
	const pinned = readJson(
		join(root, "provenance/upstream/test/fixtures/h1-contract.json"),
		"the archived H1 contract",
	);
	const forkDeltas: ForkContractDelta[] = readJson(
		join(root, "provenance/fork-h1-contract-deltas.json"),
		"the fork's H1 contract deltas",
	);
	for (const delta of forkDeltas)
		assert(
			delta.scopes.length > 0 &&
				delta.scopes.every((scope) => scope === "parent" || scope === "child"),
			`Fork delta needs parent and/or child scopes: ${delta.tool}`,
		);
	for (const scope of ["parent", "child"] as const) {
		const actual = scopes[scope];
		assert.deepEqual(actual.testSurface, pinned[scope].testSurface);
		assert.deepEqual(actual.commands, pinned[scope].commands);
		assert.deepEqual(actual.events, pinned[scope].events);
		assert.deepEqual(
			actual.tools.map((tool) => {
				const { renderCall: _call, renderResult: _result, ...rest } = tool;
				return rest;
			}),
			withForkDeltas(pinned[scope].tools, scope, forkDeltas),
		);
		const names = actual.tools.map((tool) => tool.name);
		assert.equal(new Set(names).size, names.length, "one registration each");
		// Message renderers come only from the host's hook, registered once.
		assert.deepEqual(actual.renderers, ["host-renderer"]);
	}
}
