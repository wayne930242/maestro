import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { writeSubagentSessionPolicy } from "../../maestro/adapters/pi/session.ts";
import { fixture } from "./pi-run-session-fixture.ts";

for (const [role, setting, override, expected] of [
	["planner", "", undefined, false],
	["worker", "auto-exit: true", undefined, true],
	["planner", "", true, true],
] as const)
	it(`resume of packaged ${role} with override ${override}`, async () =>
		fixture(async (f) => {
			const pack = join(f.dir, "roles");
			mkdirSync(pack);
			writeFileSync(
				join(pack, `${role}.md`),
				`---\nname: ${role}\ndescription: test role\n${setting}\n---\nRole instructions\n`,
			);
			f.options.onRolePackDiscovered = (event) => event.register(pack);
			const path = join(f.dir, "saved.jsonl");
			writeFileSync(
				path,
				JSON.stringify({
					type: "session",
					version: 3,
					id: "saved",
					cwd: f.dir,
				}) + "\n",
			);
			writeSubagentSessionPolicy(path, {
				owner: "public",
				agent: role,
				tools: ["read"],
				deniedTools: [],
			});
			const h = await f.session.resumePi({
				taskId: "resume",
				name: "Resume",
				sessionPath: path,
				message: "Continue",
				autoExit: override,
			});
			assert.match(
				f.commands[0]!,
				new RegExp(`PI_SUBAGENT_AUTO_EXIT=${Number(expected)}`),
			);
			assert.equal(
				/--tools '[^']*\bsubagent_done\b/.test(f.commands[0]!),
				!expected,
			);
			appendFileSync(
				path,
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "Plan ready" }],
					},
				}) + "\n",
			);
			f.complete(f.latest()!);
			await f.session.supervise(h, f.session.getTask("resume")!);
			assert.match(f.settled[0]!.summary, /Plan ready/);
		}));
