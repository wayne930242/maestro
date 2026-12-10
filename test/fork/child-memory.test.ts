import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { trustPiLaunch } from "../../maestro/adapters/pi/startup-trust.ts";
import isolatedContext from "../../maestro/adapters/pi/child/isolated-context.ts";
import {
	PIFY_CONSENT_FILE,
	projectMemoryConsented,
	projectMemoryTrustAssignment,
	rememberedMemoryConsent,
} from "../../maestro/adapters/pi/project-memory-consent.ts";
import { usingFixture } from "./pi-harness-adapter-fixture.ts";
import {
	decideConsent,
	envConsent,
	parseConsent,
	readConsent,
} from "./pify-consent-reference.ts";

const USER_MEMORY = "USER_MEMORY_ONLY";

/** What @pify/memory does at session start: one hidden custom message. */
const pifyMemoryInjection: ExtensionFactory = (pi) => {
	pi.on("session_start", () => {
		pi.sendMessage({
			customType: "memory-context",
			content: `<memory>${USER_MEMORY}</memory>`,
			display: false,
		});
	});
};

async function modelRequests(
	extensions: ExtensionFactory[],
	drive: (
		session: Awaited<ReturnType<typeof createAgentSession>>["session"],
	) => Promise<void>,
	responses: number,
) {
	const root = mkdtempSync(join(tmpdir(), "child-memory-"));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "project");
		mkdirSync(agentDir);
		mkdirSync(cwd);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false, keepRecentTokens: 1 },
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noContextFiles: true,
			extensionFactories: extensions,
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
		const requests: string[] = [];
		faux.setResponses(
			Array.from({ length: responses }, () => (context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("ok");
			}),
		);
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
			await session.bindExtensions({});
			await drive(session);
		} finally {
			session.dispose();
		}
		return requests;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("an isolated child's model requests carry no user memory block", async () => {
	const prompt = async (
		session: Awaited<ReturnType<typeof createAgentSession>>["session"],
	) => {
		await session.prompt("Probe");
		await session.prompt("Again");
	};
	const plain = await modelRequests([pifyMemoryInjection], prompt, 2);
	assert.equal(plain.length, 2);
	for (const request of plain) assert.match(request, /USER_MEMORY_ONLY/);

	const isolated = await modelRequests(
		[pifyMemoryInjection, isolatedContext],
		prompt,
		2,
	);
	assert.equal(isolated.length, 2);
	for (const request of isolated) {
		assert.doesNotMatch(request, /USER_MEMORY_ONLY/);
		assert.match(request, /Probe/);
	}
	assert.match(isolated[1], /Again/);
});

test("an isolated child's compaction summary request carries no user memory block", async () => {
	const compactAfterTwoTurns = async (
		session: Awaited<ReturnType<typeof createAgentSession>>["session"],
	) => {
		await session.prompt("First turn");
		await session.prompt("Second turn");
		await session.compact();
	};
	// Two turns, then the summary of the history and of the split turn's prefix.
	const plain = await modelRequests(
		[pifyMemoryInjection],
		compactAfterTwoTurns,
		4,
	);
	assert.equal(plain.length, 4);
	assert.match(plain.slice(2).join("\n"), /USER_MEMORY_ONLY/);

	const isolated = await modelRequests(
		[pifyMemoryInjection, isolatedContext],
		compactAfterTwoTurns,
		4,
	);
	assert.equal(isolated.length, 4);
	assert.match(isolated.slice(2).join("\n"), /First turn/);
	for (const request of isolated)
		assert.doesNotMatch(request, /USER_MEMORY_ONLY/);
});

interface ConsentDirs {
	root: string;
	agentDir: string;
	cwd: string;
	write(raw: string): void;
}

function withConsentRoot(run: (dirs: ConsentDirs) => void) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "child-consent-")));
	try {
		const agentDir = join(root, "agent");
		const cwd = join(root, "Project");
		mkdirSync(agentDir);
		mkdirSync(cwd);
		run({
			root,
			agentDir,
			cwd,
			write(raw) {
				writeFileSync(join(agentDir, PIFY_CONSENT_FILE), raw);
			},
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test("only a remembered memory consent for the child's cwd trusts its project", () => {
	const cases: [string, (cwd: string) => string | undefined, boolean][] = [
		["no consent file", () => undefined, false],
		["corrupt consent file", () => "{not json", false],
		[
			"no entry",
			() => JSON.stringify({ "/elsewhere": { memory: true } }),
			false,
		],
		[
			"remembered true",
			(cwd) => JSON.stringify({ [cwd.toLowerCase()]: { memory: true } }),
			true,
		],
		[
			"remembered false",
			(cwd) => JSON.stringify({ [cwd.toLowerCase()]: { memory: false } }),
			false,
		],
		[
			"only another scope",
			(cwd) => JSON.stringify({ [cwd.toLowerCase()]: { observe: true } }),
			false,
		],
		[
			"non-boolean verdict",
			(cwd) => JSON.stringify({ [cwd.toLowerCase()]: { memory: "true" } }),
			false,
		],
	];
	for (const [label, content, expected] of cases) {
		withConsentRoot((dirs) => {
			const data = content(dirs.cwd);
			if (data !== undefined) dirs.write(data);
			assert.equal(
				projectMemoryConsented(dirs.agentDir, dirs.cwd),
				expected,
				label,
			);
			assert.equal(
				projectMemoryTrustAssignment(dirs.agentDir, dirs.cwd),
				`PIFY_TRUST_PROJECT=${expected ? "" : "0"}`,
				label,
			);
		});
	}
});

test("the consent lookup matches @pify/memory's readConsent for every cwd spelling", () => {
	const files = [
		null,
		"",
		"{broken",
		"[]",
		JSON.stringify({ "/a/b": { memory: true } }),
		JSON.stringify({ "/a/b": { memory: false, observe: true } }),
		JSON.stringify({ "/A/B": { memory: true } }),
		JSON.stringify({ "c:/repo/x": { memory: true } }),
		JSON.stringify({ "/a/b": "yes", "/c": { memory: 1 } }),
		JSON.stringify({ constructor: { memory: true }, "": { memory: true } }),
		'{"__proto__": {"memory": true}}',
	];
	const cwds = [
		"/a/b",
		"/a/b/",
		"/a/b///",
		"/A/B",
		"\\a\\b",
		"C:\\Repo\\X\\",
		"c:/repo/x",
		"/c",
		"constructor",
		"__proto__",
		"/",
		"",
	];
	for (const raw of files)
		for (const cwd of cwds)
			assert.equal(
				rememberedMemoryConsent(raw, cwd),
				readConsent(parseConsent(raw), cwd, "memory") === true,
				`${raw} @ ${JSON.stringify(cwd)}`,
			);
});

/** The value the child's launch assigns, as pify's envConsent reads it. */
function childEnvOverride(memory: boolean | undefined): boolean | undefined {
	let value = "";
	withConsentRoot((dirs) => {
		if (memory !== undefined)
			dirs.write(
				JSON.stringify({ [dirs.cwd.toLowerCase()]: { memory, agents: true } }),
			);
		const assignment = projectMemoryTrustAssignment(dirs.agentDir, dirs.cwd);
		assert.match(assignment, /^PIFY_TRUST_PROJECT=/);
		value = assignment.slice("PIFY_TRUST_PROJECT=".length);
	});
	return envConsent({ PIFY_TRUST_PROJECT: value });
}

test("the child's environment never lets pify ask about memory, and never widens pi's refusal", () => {
	for (const remembered of [true, false, undefined])
		for (const projectTrusted of [true, false]) {
			const verdict = decideConsent({
				projectTrusted,
				remembered,
				hasUI: true,
				envOverride: childEnvOverride(remembered),
			});
			assert.equal(
				verdict,
				projectTrusted && remembered === true ? "allow" : "refuse",
				`remembered=${remembered} trusted=${projectTrusted}`,
			);
		}
});

test("a memory consent leaves other pify consent kinds to their own verdicts", () => {
	const envOverride = childEnvOverride(true);
	assert.equal(envOverride, undefined);
	for (const agents of [true, false])
		assert.equal(
			decideConsent({
				projectTrusted: true,
				remembered: agents,
				hasUI: true,
				envOverride,
			}),
			agents ? "allow" : "refuse",
			`agents=${agents}`,
		);
	// Unconsented memory refuses every kind: the accepted narrowing.
	assert.equal(
		decideConsent({
			projectTrusted: true,
			remembered: true,
			hasUI: true,
			envOverride: childEnvOverride(false),
		}),
		"refuse",
	);
});

test("a symlinked child cwd is looked up by the physical path Pi reports", () => {
	withConsentRoot((dirs) => {
		dirs.write(JSON.stringify({ [dirs.cwd.toLowerCase()]: { memory: true } }));
		const link = join(dirs.root, "link");
		symlinkSync(dirs.cwd, link);
		assert.equal(projectMemoryConsented(dirs.agentDir, link), true);
	});
});

test("a symlinked trust store updates the existing dotfiles target in place", () =>
	withConsentRoot(({ agentDir, cwd, root }) => {
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		const target = join(root, "dotfiles.json");
		const link = join(agentDir, "trust.json");
		writeFileSync(target, JSON.stringify({ [agentDir]: false }));
		const inode = lstatSync(target).ino;
		symlinkSync(target, link);
		assert.equal(trustPiLaunch(agentDir, cwd), `trusted ${cwd} at launch`);
		assert.ok(lstatSync(link).isSymbolicLink());
		assert.equal(lstatSync(target).ino, inode);
		assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), {
			[cwd]: true,
			[agentDir]: false,
		});
	}));

test("a project-local symlinked trust store cannot redirect a write outside its agent directory", () =>
	withConsentRoot(({ agentDir, cwd, root }) => {
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		const target = join(root, "other.json");
		writeFileSync(target, "{}");
		symlinkSync(target, join(agentDir, "trust.json"));
		assert.throws(
			() => trustPiLaunch(agentDir, cwd, true),
			/outside its agent directory/,
		);
		assert.equal(readFileSync(target, "utf8"), "{}");
	}));

for (const policy of ["never", "always"] as const) {
	test(`Pi defaultProjectTrust=${policy} needs no saved decision`, () =>
		withConsentRoot(({ agentDir, cwd }) => {
			mkdirSync(join(cwd, ".pi"));
			writeFileSync(
				join(cwd, ".pi", "settings.json"),
				JSON.stringify({ defaultProjectTrust: "ask" }),
			);
			writeFileSync(
				join(agentDir, "settings.json"),
				JSON.stringify({ defaultProjectTrust: policy }),
			);
			const file = join(agentDir, "trust.json");
			const result = trustPiLaunch(agentDir, cwd);
			assert.equal(existsSync(file), false);
			if (policy === "never")
				assert.match(result ?? "", /refused.*defaultProjectTrust=never/);
			else assert.equal(result, undefined);
			// Pi consults a saved decision before the default, in either direction.
			const explicit = JSON.stringify({ [cwd]: policy === "never" });
			writeFileSync(file, explicit);
			const existing = trustPiLaunch(agentDir, cwd);
			assert.equal(readFileSync(file, "utf8"), explicit);
			if (policy === "always")
				assert.match(existing ?? "", /existing decision retained/);
			else assert.equal(existing, undefined);
		}));
}

test("fresh and resumed Pi trust exactly the launched cwd and preserve a nearer refusal", () =>
	usingFixture(async (f) => {
		const cwd = realpathSync(f.root);
		const agentDir = join(cwd, "test-agent");
		mkdirSync(agentDir);
		mkdirSync(join(cwd, ".pi", "skills"), { recursive: true });
		const prev = process.env.PI_CODING_AGENT_DIR;
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const file = join(agentDir, "trust.json");
		const preambles: string[] = [];
		f.operations.runScript = (_s, _cmd, opts) => {
			preambles.push(opts.scriptPreamble);
			return opts.scriptPath;
		};
		try {
			const child = await f.adapter.spawn(f.options);
			assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [cwd]: true });
			assert.ok(preambles[0].includes(`trusted ${cwd} at launch`));
			writeFileSync(
				child.sessionId,
				JSON.stringify({ type: "session", version: 3, id: child.id, cwd }) +
					"\n",
			);
			await f.adapter.kill(child);
			rmSync(file);
			const resumed = await f.adapter.resume({
				name: "resume",
				sessionId: child.sessionId,
			});
			assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { [cwd]: true });
			await f.adapter.kill(resumed);
			const refused = JSON.stringify({ [join(cwd, "..")]: false });
			writeFileSync(file, refused);
			await f.adapter.resume({ name: "refused", sessionId: child.sessionId });
			assert.equal(readFileSync(file, "utf8"), refused);
			assert.match(preambles[2], /refused/);
		} finally {
			if (prev === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = prev;
		}
	}));

for (const consented of [true, false]) {
	test(`fresh and resumed children get PIFY_TRUST_PROJECT=${consented ? "(empty)" : 0}`, (t) =>
		usingFixture(async (f) => {
			const previous = process.env.PIFY_TRUST_PROJECT;
			// A value left in the parent's shell must not decide for the child.
			process.env.PIFY_TRUST_PROJECT = consented ? "0" : "1";
			// Both launches export the parent's PI_CODING_AGENT_DIR to the child.
			const childAgentDir = process.env.PI_CODING_AGENT_DIR!;
			assert.ok(childAgentDir);
			const entry = JSON.stringify({
				[realpathSync(f.root).toLowerCase()]: { memory: consented },
			});
			writeFileSync(join(childAgentDir, PIFY_CONSENT_FILE), entry);
			t.after(() => {
				rmSync(join(childAgentDir, PIFY_CONSENT_FILE), { force: true });
				if (previous === undefined) delete process.env.PIFY_TRUST_PROJECT;
				else process.env.PIFY_TRUST_PROJECT = previous;
			});
			const commands: string[] = [];
			f.operations.runScript = (_surface, command, { scriptPath }) => {
				commands.push(command);
				return scriptPath;
			};
			const h = await f.adapter.spawn(f.options);
			writeFileSync(
				h.sessionId,
				JSON.stringify({ type: "session", version: 3, id: h.id, cwd: f.root }) +
					"\n",
			);
			await f.adapter.kill(h);
			await f.adapter.resume({ name: "renamed", sessionId: h.sessionId });
			assert.equal(commands.length, 2);
			for (const command of commands) {
				const values = Array.from(
					command.matchAll(/(?:^| )PIFY_TRUST_PROJECT=(\S*)/g),
					(m) => m[1],
				);
				assert.deepEqual(values, [consented ? "" : "0"], command);
			}
		}));
}
