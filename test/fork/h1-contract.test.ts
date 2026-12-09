import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
	assertH1Contract,
	type ForkContractDelta,
	withForkDeltas,
} from "../../scripts/h1-contract.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

// test:package checks the installed factory against H1's archived contract
// plus the fork's recorded deltas, but only when a tarball is packed (CI and
// the publish run). The same check on the source factory makes a tool-schema
// change without its delta fail in npm test, before a release is tagged.
test("the source factory registers H1's contract plus the fork's recorded deltas", () => {
	const home = realpathSync(
		mkdtempSync(join(tmpdir(), "maestro h1 contract ")),
	);
	try {
		const output = execFileSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				join(root, "scripts/capture-pi-factory.ts"),
				join(root, "maestro/pi.ts"),
				join(root, "pi-extension/subagents/config-path.ts"),
				join(home, "agent dir"),
			],
			{
				cwd: root,
				// Never inherit operator Pi config, loader hooks or credentials.
				env: { PATH: process.env.PATH, HOME: home, TMPDIR: home },
				encoding: "utf8",
				timeout: 120_000,
			},
		);
		assertH1Contract(JSON.parse(output).scopes, root);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test("a fork delta applies exactly as recorded", () => {
	const tools = [{ name: "t", description: "one two", parameters: {} }];
	const delta = (extra: Partial<ForkContractDelta>): ForkContractDelta => ({
		scopes: ["parent"],
		tool: "t",
		path: ["description"],
		op: "replace",
		from: "two",
		to: "three",
		reason: "r",
		...extra,
	});
	assert.deepEqual(withForkDeltas(tools, "parent", [delta({})]), [
		{ name: "t", description: "one three", parameters: {} },
	]);
	// Another scope's delta leaves this scope on H1's pin.
	assert.deepEqual(withForkDeltas(tools, "child", [delta({})]), tools);
	assert.deepEqual(
		withForkDeltas(tools, "parent", [
			delta({ op: "add", path: ["parameters", "x"], value: 1 }),
		]),
		[{ name: "t", description: "one two", parameters: { x: 1 } }],
	);
	assert.throws(
		() => withForkDeltas(tools, "parent", [delta({ from: "four" })]),
		/must occur once in H1/,
	);
	assert.throws(
		() => withForkDeltas(tools, "parent", [delta({ path: ["nope", "x"] })]),
		/path is absent from H1/,
	);
	assert.throws(
		() =>
			withForkDeltas(tools, "parent", [
				delta({ op: "add", path: ["description"], value: "x" }),
			]),
		/adds an H1 key/,
	);
	assert.throws(
		() =>
			withForkDeltas(tools, "parent", [
				delta({ op: "add", value: undefined, path: ["parameters", "y"] }),
			]),
		/adds no value/,
	);
	assert.throws(
		() => withForkDeltas(tools, "parent", [delta({ to: undefined })]),
		/replaces no string/,
	);
	assert.throws(
		() =>
			withForkDeltas(tools, "parent", [
				// SAFETY: deliberately an op outside the type, as a hand-edited
				// delta file could hold; the check must refuse it.
				delta({ op: "move" as ForkContractDelta["op"] }),
			]),
		/Unknown fork delta op/,
	);
});
