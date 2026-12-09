import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionFactory,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	launchPiSubagent,
	type FreshPiLaunchRequest,
} from "../../maestro/adapters/pi/launch.ts";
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

test("isolated role definition rejects fork but allows lineage-only", () =>
	usingFixture(async (f) => {
		const rejected = catalog(f.root, "isolated: true\nsession-mode: fork");
		assert.equal(rejected.agents.length, 0);
		assert.match(rejected.diagnostics[0].message, /isolated.*fork/i);
		const { role } = catalog(
			f.root,
			"isolated: true\nsession-mode: lineage-only",
		).agents[0];
		const child = await f.adapter.spawn({ ...f.options, role });
		try {
			const lines = readFileSync(child.sessionId, "utf8").trim().split("\n");
			assert.equal(lines.length, 1);
			assert.equal(
				JSON.parse(lines[0]).parentSession,
				join(f.root, "parent", "parent.jsonl"),
			);
		} finally {
			await f.adapter.kill(child);
		}
	}));

for (const [label, sessionMode, fork, handoff] of [
	["a fork default", "fork", undefined, undefined],
	["a fork override", "standalone", true, undefined],
	["a worktree handoff", "standalone", undefined, { leafId: "leaf" }],
] as const) {
	test(`isolated launch rejects ${label} before acquiring a surface`, () =>
		usingFixture(async (f) => {
			const sessionDir = join(f.root, "parent");
			const request: FreshPiLaunchRequest = {
				kind: "fresh",
				name: "probe",
				task: "Probe",
				agent: "probe",
				fork,
				handoff,
				worktree: handoff && { branch: "handoff" },
				parent: {
					cwd: f.root,
					sessionFile: join(sessionDir, "parent.jsonl"),
					sessionId: "parent",
					sessionDir,
					agentDir: join(f.root, "agent"),
				},
				runtimePlan: {
					model: "fake/test",
					provider: "fake",
					modelId: "test",
					thinking: "off",
					modelSource: "request",
					thinkingSource: "request",
				},
				behavior: {
					sessionMode,
					isolated: true,
					deniedTools: [],
					interactive: false,
					autoExit: true,
				},
			};
			await assert.rejects(
				launchPiSubagent(request, f.operations),
				/isolated.*fork/i,
			);
			assert.equal(f.surface.listSurfaces().length, 0);
		}));
}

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

test("isolated child under agentDir excludes global instructions and extension-discovered skills from its first model request", (t) =>
	usingFixture(async (f) => {
		const agentDir = join(f.root, "agent");
		const cwd = join(agentDir, "project");
		const previous = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		t.after(() => {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous;
		});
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
		// Import the command's `-e` entries natively rather than passing them as
		// extension paths: Pi's jiti loader evaluates a transpiled second copy of
		// every source file under the same URL, and V8 coverage of that copy hides
		// this process's real line hits across the child graph. Path-loaded
		// extensions load before inline ones, so they stay first.
		const entries = await Promise.all(
			Array.from(command.matchAll(/ -e '([^']+)'/g), async ([, path]) => {
				const entry: { default: ExtensionFactory } = await import(
					pathToFileURL(path).href
				);
				return { name: path, factory: entry.default };
			}),
		);
		assert.equal(entries.length, 2, command);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: command.includes(" --no-skills "),
			noContextFiles: command.includes(" --no-context-files "),
			extensionFactories: [
				...entries,
				(pi) => {
					pi.on("resources_discover", () => ({ skillPaths: [skillDir] }));
				},
			],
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
			assert.deepEqual(loader.getSkills().skills, []);
			await session.bindExtensions({});
			assert.ok(
				loader.getSkills().skills.some((skill) => skill.name === "listed"),
				"the extension supplied an otherwise disabled skill",
			);
			await session.prompt("Probe");
		} finally {
			session.dispose();
		}
		assert.match(request, /ANCESTOR_ONLY.*PROJECT_ONLY/);
		assert.doesNotMatch(request, /GLOBAL_ONLY|<available_skills>/);
	}));
