import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { discoverAgentCatalog } from "../../maestro/core/roles/discovery.ts";

// A role's `sandbox:` frontmatter is a codex child's `codex exec` sandbox.

it("reads a role's sandbox and refuses a value wider than workspace-write", () => {
	const root = mkdtempSync(join(tmpdir(), "maestro-codex-role-"));
	try {
		const agents = join(root, "agent", "agents");
		mkdirSync(agents, { recursive: true });
		const role = (name: string, frontmatter: string) =>
			writeFileSync(
				join(agents, `${name}.md`),
				`---\nname: ${name}\nmodel: codex/gpt-6.3-astra\n${frontmatter}---\nWatch and listen.\n`,
			);
		role("media-tester", "");
		role("fixer", "sandbox: workspace-write\n");
		role("reader", "sandbox: read-only\n");
		role("wide", "sandbox: danger-full-access\n");
		role("twice", "sandbox: read-only\nsandbox: workspace-write\n");
		const catalog = discoverAgentCatalog({
			agentConfigDir: join(root, "agent"),
			cwd: root,
		});
		const sandbox = (name: string) =>
			catalog.agents.find((agent) => agent.name === name)?.role.defaults
				?.sandbox;
		assert.equal(sandbox("media-tester"), undefined);
		assert.equal(sandbox("fixer"), "workspace-write");
		assert.equal(sandbox("reader"), "read-only");
		assert.deepEqual(catalog.agents.map((agent) => agent.name).sort(), [
			"fixer",
			"media-tester",
			"reader",
		]);
		const refused = (name: string) =>
			catalog.diagnostics.find((d) => d.agentName === name)?.message ?? "";
		assert.match(
			refused("wide"),
			/sandbox must be read-only or workspace-write/,
		);
		assert.match(refused("twice"), /sandbox may be declared only once/);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
