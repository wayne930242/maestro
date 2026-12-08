import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { discoverAgentCatalog } from "../../maestro/core/roles/discovery.ts";
import { usingFixture } from "./pi-harness-adapter-fixture.ts";

function catalog(root: string, fields: string) {
	const dir = join(root, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, "probe.md"),
		`---\nname: probe\ntools: read\nauto-exit: true\n${fields}\n---\nProbe identity.`,
	);
	return discoverAgentCatalog({
		agentConfigDir: join(root, "agent"),
		cwd: root,
	});
}

test("reject invalid isolation and conflicting skill declarations", () =>
	usingFixture(async ({ root }) => {
		for (const fields of [
			"isolated: yes",
			"isolated: true\nskills: x",
			"isolated: true\nskill: x",
			"isolated: true\nskills:",
		]) {
			const result = catalog(root, fields);
			assert.equal(result.agents.length, 0, fields);
			assert.match(result.diagnostics[0].message, /isolated/);
		}
	}));

for (const isolated of [true, false]) {
	test(`fresh and resumed Pi resources for isolated=${isolated}`, () =>
		usingFixture(async (f) => {
			const role = catalog(f.root, `isolated: ${isolated}`).agents[0].role;
			const commands: string[] = [];
			f.operations.runScript = (_surface, command, { scriptPath }) => {
				commands.push(command);
				return scriptPath;
			};
			const h = await f.adapter.spawn({ ...f.options, role });
			writeFileSync(
				h.sessionId,
				JSON.stringify({ type: "session", version: 3, id: h.id, cwd: f.root }) +
					"\n",
			);
			await f.adapter.kill(h);
			await f.adapter.resume({ name: "renamed", sessionId: h.sessionId });
			assert.equal(commands.length, 2);
			for (const command of commands) {
				assert.equal(command.includes(" --no-skills "), isolated);
				assert.equal(command.includes(" --no-context-files "), isolated);
				assert.match(command, /PI_SUBAGENT_SKILLS='\[\]'/);
				assert.match(command, /--tools 'read,caller_ping'/);
			}
		}));
}

test("a caller cannot inject skills into an isolated role", () =>
	usingFixture(async (f) => {
		const role = catalog(f.root, "isolated: true").agents[0].role;
		await assert.rejects(
			f.adapter.spawn({
				...f.options,
				role,
				behavior: { skills: ["override"] },
			}),
			/isolated.*skills/i,
		);
	}));

test("isolated child's first model request keeps project context but no global instructions or skill list", () =>
	usingFixture(async (f) => {
		const cwd = join(f.root, "project");
		const agentDir = join(f.root, "agent");
		const skillDir = join(agentDir, "skills", "listed");
		mkdirSync(skillDir, { recursive: true });
		mkdirSync(cwd);
		writeFileSync(
			join(skillDir, "SKILL.md"),
			"---\nname: listed\ndescription: Normally listed.\n---\nSkill body.",
		);
		writeFileSync(join(agentDir, "AGENTS.md"), "GLOBAL_ONLY");
		writeFileSync(join(f.root, "CLAUDE.md"), "ANCESTOR_ONLY");
		writeFileSync(join(cwd, "AGENTS.md"), "PROJECT_ONLY");
		const role = catalog(cwd, "isolated: true").agents[0].role;
		let command = "";
		f.operations.runScript = (_surface, cmd, options) => {
			command = cmd;
			return options.scriptPath;
		};
		const h = await f.adapter.spawn({ ...f.options, cwd, role });
		await f.adapter.kill(h);
		const settingsManager = SettingsManager.inMemory();
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: command.includes(" --no-skills "),
			noContextFiles: command.includes(" --no-context-files "),
			additionalExtensionPaths: Array.from(
				command.matchAll(/ -e '([^']+)'/g),
				(m) => m[1],
			),
		});
		await loader.reload();
		assert.deepEqual(loader.getExtensions().errors, []);
		const modelRuntime = await ModelRuntime.create({
			authPath: join(agentDir, "auth.json"),
			modelsPath: null,
			refreshOnCreate: false,
		});
		const faux = fauxProvider();
		modelRuntime.registerNativeProvider(faux.provider);
		await modelRuntime.setRuntimeApiKey(faux.getModel().provider, "fixture");
		let request = "";
		faux.setResponses([
			(context) => {
				request = JSON.stringify(context.messages);
				return fauxAssistantMessage("ok");
			},
		]);
		const { session } = await createAgentSession({
			cwd,
			agentDir,
			modelRuntime,
			model: faux.getModel(),
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager,
		});
		try {
			await session.prompt("Probe");
		} finally {
			session.dispose();
		}
		assert.match(request, /ANCESTOR_ONLY.*PROJECT_ONLY/);
		assert.doesNotMatch(request, /GLOBAL_ONLY|<available_skills>/);
	}));
