import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	AgyHarnessAdapter,
	type AgySpawnOptions,
} from "../../maestro/adapters/agy/agy-harness-adapter.ts";
import {
	buildAgyBrief,
	exitSidecarFile,
	readAgyRunFile,
	sessionRecordFile,
	stopRecordFile,
} from "../../maestro/adapters/agy/protocol.ts";
import type { PiLaunchOperations } from "../../maestro/adapters/pi/launch-operations.ts";
import { AcquisitionUncertainError } from "../../maestro/core/surface-provider.ts";
import { SupervisionCoordinator } from "../../maestro/core/supervision.ts";
import { FileWakeRegistry } from "../../maestro/core/wake.ts";
import type { ResolvedRuntimePlan } from "../../maestro/core/routing.ts";
import type { AgentHandle } from "../../maestro/core/types.ts";
import { FakeSurfaceProvider } from "../../maestro/surfaces/fake/fake-surface-provider.ts";
import { agyWorld, question, report, type AgyWorld } from "./agy-fixture.ts";

const plan = (
	extra: Partial<ResolvedRuntimePlan> = {},
): ResolvedRuntimePlan => ({
	provider: "agy",
	modelId: "Gemini 3.8 Flash (Medium)",
	model: "agy/Gemini 3.8 Flash (Medium)",
	thinking: "high",
	modelSource: "request",
	thinkingSource: "parent",
	...extra,
});

async function using(
	run: (f: {
		world: AgyWorld;
		provider: FakeSurfaceProvider;
		operations: PiLaunchOperations;
		adapter: AgyHarnessAdapter;
		scripts: { surface: string; command: string; scriptPath: string }[];
		spawn(
			task?: string,
			extra?: Partial<AgySpawnOptions>,
			env?: NodeJS.ProcessEnv,
		): Promise<AgentHandle>;
		finished: Promise<number | null>[];
		slots: string;
		env(next: NodeJS.ProcessEnv): void;
	}) => Promise<void>,
) {
	const world = agyWorld();
	const provider = new FakeSurfaceProvider();
	const scripts: { surface: string; command: string; scriptPath: string }[] =
		[];
	const finished: Promise<number | null>[] = [];
	let runEnv: NodeJS.ProcessEnv = {};
	const operations: PiLaunchOperations = {
		createPane: (name, cwd) => provider.createSurface({ name, cwd: cwd! }),
		createWorktree: () => {
			throw new Error("no worktrees");
		},
		waitForShellReady: async () => {},
		runScript(surface, command, options) {
			scripts.push({ surface, command, scriptPath: options.scriptPath });
			finished.push(world.run(command, runEnv));
			return options.scriptPath;
		},
		closePane: (pane) => provider.closeSurface(pane),
	};
	const supervision = new SupervisionCoordinator(
		async () => ({
			complete: true,
			panes: provider
				.listSurfaces()
				.map((s) => ({ paneId: s.id, workspaceId: "w" })),
		}),
		(id) => provider.inspectSurface(id),
		false,
		new FileWakeRegistry(),
	);
	const slots = join(world.root, "slots");
	const adapter = new AgyHarnessAdapter({
		command: join(world.bin, "agy"),
		surface: provider,
		operations,
		parent: {
			cwd: world.root,
			sessionId: "parent",
			sessionDir: join(world.root, "sessions"),
		},
		supervision,
		slotDirectory: slots,
	});
	try {
		await run({
			world,
			provider,
			operations,
			adapter,
			scripts,
			finished,
			slots,
			env(next) {
				runEnv = next;
			},
			spawn(task = "do it", extra = {}, env = {}) {
				runEnv = env;
				return adapter.spawn({
					name: "Agy worker",
					task,
					cwd: world.root,
					sessionId: "parent",
					role: {
						name: "",
						version: "1",
						description: "",
						systemPrompt: "ROLE BODY",
						allowedTools: [],
					},
					resolvedLaunch: { runtimePlan: plan(), cwd: world.root },
					...extra,
				});
			},
		});
	} finally {
		await Promise.all(finished);
		supervision.close();
		rmSync(world.root, { recursive: true, force: true });
	}
}

const wait = (signal = new AbortController().signal) => signal;

describe("agy harness adapter", () => {
	it("launches unmodified agy in a Herdr pane and reads the report block", async () =>
		using(async ({ world, adapter, scripts, spawn, finished, slots }) => {
			const handle = await spawn(
				"Fix the bug",
				{},
				{
					FAKE_AGY_REPLY: report("Fixed it; tests pass."),
				},
			);
			assert.equal(handle.harness, "agy");
			const [{ command, scriptPath }] = scripts;
			assert.match(command, /MAESTRO_AGY_RUN='[^']+\.agy\.json'/);
			assert.match(command, /MAESTRO_AGY_PANE='fake-surface-1'/);
			assert.match(
				command,
				/\/agy' --settings '[^']+' -i "\$\(cat '[^']+\.md'\)" --model 'gemini-flash-medium'; echo '__SUBAGENT_DONE_'\$\?'__'$/,
			);
			// Never a permission bypass, a system prompt or a per-turn input stream.
			assert.doesNotMatch(
				command,
				/dangerously|system-prompt|stream-json|--effort/,
			);
			assert.match(
				scriptPath,
				/artifacts\/parent\/subagent-scripts\/agy-worker-.+\.sh$/,
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			await Promise.all(finished);
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.exitCode, 0);
			assert.equal(evidence.finalMessage?.text, "Fixed it; tests pass.");
			assert.equal(evidence.sessionRef, handle.sessionId);
			const [launch] = world.launches();
			assert.equal(launch.run, handle.sessionId);
			assert.deepEqual(
				JSON.parse(launch.args[launch.args.indexOf("--settings") + 1]),
				{ trustedWorkspaces: [world.root], model: "Gemini 3.8 Flash (Medium)" },
			);
			// The brief is the first user message: protocol, then the task; no role body.
			const brief = launch.args[launch.args.indexOf("-i") + 1];
			assert.match(brief, /only through Herdr/);
			assert.match(brief, /=== MAESTRO REPORT BEGIN ===/);
			assert.match(brief, /=== MAESTRO QUESTION BEGIN ===/);
			assert.ok(brief.endsWith("Task:\nFix the bug"));
			assert.doesNotMatch(brief, /ROLE BODY/);
			// The conversation is kept for a resume; the slot is free again.
			assert.match(
				readAgyRunFile(handle.sessionId)?.conversationId ?? "",
				/^conv-/,
			);
			assert.deepEqual(readdirSync(slots), []);
			assert.match(
				readFileSync(world.herdrLog, "utf8"),
				/pane report-agent --source maestro-agy --agent agy --state idle fake-surface-1/,
			);
			assert.equal(await adapter.getState(handle), "done");
			assert.equal(adapter.exitCode(handle), 0);
			// A finished child takes no steer: it is resumed instead.
			await assert.rejects(
				adapter.sendInput(handle, "more"),
				/already finished; resume it with subagent_resume/,
			);
		}));

	it("turns a question block into a help request", async () =>
		using(async ({ adapter, spawn }) => {
			const handle = await spawn(
				"Pick",
				{},
				{
					FAKE_AGY_REPLY: question("A or B? I recommend A."),
				},
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "ping");
			assert.deepEqual(evidence.ping, {
				name: "Agy worker",
				message: "A or B? I recommend A.",
			});
		}));

	it("passes agy's own error and an explicit effort", async () =>
		using(async ({ adapter, spawn, scripts }) => {
			const handle = await spawn(
				"x",
				{
					resolvedLaunch: {
						runtimePlan: plan({ thinking: "off", thinkingSource: "request" }),
					},
				},
				{ FAKE_AGY_REASON: "ERROR", FAKE_AGY_ERROR: "quota exhausted" },
			);
			assert.match(scripts[0].command, /--effort 'none'/);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "error");
			assert.equal(evidence.errorMessage, "quota exhausted");
			assert.equal(evidence.errorSource, "child");
		}));

	it("falls back to the pane when the hook recorded nothing", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			provider.appendScreen(
				handle.surfaceId!,
				`${report("From the pane.")}\n__SUBAGENT_DONE_0__`,
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "sentinel");
			assert.equal(evidence.finalMessage?.text, "From the pane.");
		}));

	it("keeps the transcript's last message when no block was written", async () =>
		using(async ({ adapter, spawn }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_REPLY: "plain answer" });
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.finalMessage?.text, "plain answer");
		}));

	it("steers through Herdr and waits for the steer's own turn", async () =>
		using(async ({ adapter, spawn, provider, finished, world }) => {
			const handle = await spawn(
				"x",
				{},
				{
					FAKE_AGY_HOOK: "",
					FAKE_AGY_REPLY: "first",
				},
			);
			await Promise.all(finished);
			await adapter.sendInput(handle, "  also\n\ncheck lint  ");
			assert.deepEqual(provider.commands(handle.surfaceId!), [
				"Parent: also check lint",
			]);
			await assert.rejects(adapter.sendInput(handle, " \n "), /nonempty/);
			const brain = join(world.home, "brain");
			const conversation = readdirSync(brain)[0];
			const path = join(brain, conversation, "transcript.jsonl");
			const run = handle.sessionId;
			// agy's first turn ended before it took the queued steer.
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({ conversationId: conversation, transcriptPath: path }),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			const pending = adapter.awaitCompletion(handle, wait());
			setTimeout(() => {
				appendFileSync(
					path,
					`${JSON.stringify({ type: "USER_INPUT", content: "also check lint" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("lint clean") })}\n`,
				);
				setTimeout(
					() =>
						writeFileSync(
							exitSidecarFile(run),
							JSON.stringify({ type: "done" }),
						),
					200,
				);
			}, 300);
			const evidence = await pending;
			assert.equal(evidence.finalMessage?.text, "lint clean");
		}));

	it("interrupts with Escape and cancels by closing its pane", async () =>
		using(async ({ adapter, spawn, provider, slots }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await adapter.interrupt(handle);
			assert.equal(handle.surfaceId, "fake-surface-1");
			assert.equal(await adapter.confirmTerminated(handle), false);
			assert.equal(readdirSync(slots).length, 1);
			await adapter.kill(handle);
			assert.equal(
				(await provider.inspectSurface(handle.surfaceId!)).kind,
				"missing",
			);
			assert.equal(await adapter.confirmTerminated(handle), true);
			assert.deepEqual(readdirSync(slots), []);
			assert.equal(await adapter.getState(handle), "unknown");
			assert.equal(
				await adapter.confirmTerminated({ ...handle, id: "other" }),
				false,
			);
		}));

	it("reports pane state and reads the pane", async () =>
		using(async ({ adapter, spawn, provider, world }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			for (const [status, state] of [
				["working", "working"],
				["blocked", "blocked"],
				["idle", "idle"],
				["unknown", "unknown"],
			] as const) {
				provider.scriptInspection(handle.surfaceId!, {
					kind: "present",
					agentStatus: status,
					observedAt: Date.now(),
				});
				assert.equal(await adapter.getState(handle), state);
			}
			assert.equal(
				await adapter.getState({ ...handle, harness: "pi" }),
				"unknown",
			);
			provider.appendScreen(handle.surfaceId!, "hello");
			assert.match(await adapter.readOutput(handle, 2), /hello/);
			assert.throws(
				() => adapter.getRunningChild({ ...handle, id: "nope" }),
				/Unknown agy child/,
			);
			assert.equal(
				new AgyHarnessAdapter({
					...adapter["options"],
					command: join(world.root, "missing"),
				}).isAvailable(),
				false,
			);
			assert.equal(
				new AgyHarnessAdapter({
					...adapter["options"],
					command: join(world.bin, "agy"),
				}).isAvailable(),
				true,
			);
			await adapter.kill(handle);
		}));

	it("resumes the recorded conversation in a new pane", async () =>
		using(async ({ adapter, spawn, scripts, world, finished, env }) => {
			const first = await spawn(
				"x",
				{},
				{ FAKE_AGY_REPLY: question("Which?") },
			);
			await adapter.awaitCompletion(first, wait());
			await Promise.all(finished);
			env({ FAKE_AGY_REPLY: report("Done with A.") });
			const saved = readAgyRunFile(first.sessionId)!;
			const resumed = await adapter.resume({
				name: "Agy worker",
				sessionId: first.sessionId,
				message: "Use A.",
			});
			assert.notEqual(resumed.id, first.id);
			assert.match(
				scripts[1].command,
				new RegExp(`--conversation '${saved.conversationId}' -i`),
			);
			const evidence = await adapter.awaitCompletion(resumed, wait());
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.finalMessage?.text, "Done with A.");
			const args = world.launches()[1].args;
			assert.match(
				args[args.indexOf("-i") + 1],
				/^Parent: Use A\.\n\n\(End this turn with a === MAESTRO REPORT BEGIN === or === MAESTRO QUESTION BEGIN === block/,
			);
			assert.equal(
				readAgyRunFile(resumed.sessionId)?.conversationId,
				saved.conversationId,
			);
		}));

	it("refuses what an agy child cannot do", async () =>
		using(async ({ adapter, spawn, world, operations, provider }) => {
			const refusals: [Partial<AgySpawnOptions>, RegExp][] = [
				[{ env: { A: "1" } }, /no environment overrides/],
				[{ worktreeRequest: { branch: "b" } }, /managed worktrees/],
				[
					{ surface: { id: "s", runCommand() {}, readScreen: () => "" } },
					/opens its own Herdr pane/,
				],
				[{ behavior: { persistent: true } }, /persistent/],
				[{ behavior: { notify: true } }, /notices/],
				[{ session: { mode: "fork" } }, /cannot fork/],
				[
					{
						runtime: {
							model: "agy/y",
							thinking: "high",
							fallbacks: [{ model: "agy/x", thinking: "high" }],
						},
					},
					/owns agy fallbacks/,
				],
				[
					{
						resolvedLaunch: {
							runtimePlan: { ...plan(), provider: "anthropic" },
						},
					},
					/agy\/<model> plan/,
				],
			];
			for (const [extra, pattern] of refusals)
				await assert.rejects(spawn("x", extra), pattern);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: join(world.root, "none.agy.json"),
				}),
				/Not an agy run file/,
			);
			const stale = join(world.root, "stale.agy.json");
			writeFileSync(
				stale,
				JSON.stringify({
					version: 1,
					kind: "maestro-agy-run",
					id: "s",
					name: "s",
					cwd: world.root,
					model: "m",
				}),
			);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: stale,
				}),
				/recorded no conversation id/,
			);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: stale,
					env: { A: "1" },
				}),
				/environment/,
			);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: stale,
					surface: { id: "s", runCommand() {}, readScreen: () => "" },
				}),
				/own Herdr pane/,
			);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: stale,
					tools: ["read"],
				}),
				/no Pi tools/,
			);
			const native = new AgyHarnessAdapter({
				...adapter["options"],
				operations: {
					...operations,
					nativeExecution: {
						start: async () => "t1",
						inspect: async () => ({ kind: "live" }),
						terminate: async () => {},
					},
				},
			});
			await assert.rejects(
				native.spawn({
					name: "n",
					task: "t",
					cwd: world.root,
					sessionId: "p",
					role: {
						name: "",
						version: "1",
						description: "",
						systemPrompt: "",
						allowedTools: [],
					},
					resolvedLaunch: { runtimePlan: plan() },
				}),
				/legacy Herdr pane/,
			);
			// A refused launch leaves no pane behind.
			assert.deepEqual(provider.listSurfaces(), []);
		}));

	it("caps agy children machine-wide and frees a dead parent's slot", async () =>
		using(async ({ adapter, spawn, slots, provider }) => {
			mkdirSync(slots, { recursive: true });
			writeFileSync(
				join(slots, "slot-0.json"),
				JSON.stringify({ pid: 2 ** 22 + 12345, run: "dead" }),
			);
			const one = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			const two = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await assert.rejects(
				spawn("x", {}, { FAKE_AGY_HOOK: "" }),
				/at most 2 children at a time on this machine; busy: .+\.agy\.json, .+\.agy\.json/,
			);
			assert.equal(provider.listSurfaces().length, 2);
			await adapter.kill(one);
			const three = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await adapter.kill(two);
			await adapter.kill(three);
			assert.deepEqual(readdirSync(slots), []);
		}));

	it("keeps an uncertain dispatch's owner and rolls back a failed one", async () =>
		using(async ({ adapter, spawn, operations, provider, slots }) => {
			operations.runScript = () => {
				throw new AcquisitionUncertainError("timed out", {
					kind: "command-dispatch",
					surfaceId: "fake-surface-1",
				});
			};
			const owned = await spawn("x");
			assert.match(
				owned.launchFailure ?? "",
				/Launch outcome uncertain; pane fake-surface-1/,
			);
			await adapter.kill(owned);
			operations.runScript = () => {
				throw new Error("no shell");
			};
			await assert.rejects(spawn("x"), /no shell/);
			assert.deepEqual(provider.listSurfaces(), []);
			assert.deepEqual(readdirSync(slots), []);
			operations.closePane = () => {
				throw new Error("close refused");
			};
			await assert.rejects(
				spawn("x"),
				/no shell; rollback unconfirmed: close refused; pane retained: fake-surface-3/,
			);
			assert.ok(existsSync(slots));
		}));
	// R-F001: only the root conversation's Stop ends the run.
	it("ignores a stop recorded for another conversation", async () =>
		using(async ({ adapter, spawn, finished, world }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await Promise.all(finished);
			const run = handle.sessionId;
			const brain = join(world.home, "brain");
			const root = readdirSync(brain)[0];
			const rootTranscript = join(brain, root, "transcript.jsonl");
			writeFileSync(
				sessionRecordFile(run),
				JSON.stringify({
					conversationId: root,
					transcriptPath: rootTranscript,
				}),
			);
			const subTranscript = join(world.root, "sub.jsonl");
			writeFileSync(
				subTranscript,
				`${JSON.stringify({ type: "USER_INPUT", content: "sub task" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("sub result") })}\n`,
			);
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({
					conversationId: "sub-7",
					rootConversationId: root,
					transcriptPath: subTranscript,
				}),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			const pending = adapter.awaitCompletion(handle, wait());
			setTimeout(() => {
				appendFileSync(
					rootTranscript,
					`${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("root result") })}\n`,
				);
				writeFileSync(
					stopRecordFile(run),
					JSON.stringify({
						conversationId: root,
						transcriptPath: rootTranscript,
					}),
				);
				writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			}, 300);
			const evidence = await pending;
			assert.equal(evidence.finalMessage?.text, "root result");
			assert.equal(readAgyRunFile(run)?.conversationId, root);
			assert.equal(readAgyRunFile(run)?.transcriptPath, rootTranscript);
		}));

	// R-F002: a transcript answer without a block is the answer, whatever the pane shows.
	it("never takes the brief's example block from the pane over the transcript", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn(
				"Say hi",
				{},
				{
					FAKE_AGY_REPLY: "Plain answer, no block.",
				},
			);
			provider.appendScreen(
				handle.surfaceId!,
				`${buildAgyBrief({ name: "Agy worker", id: handle.id, task: "Say hi" })}\nPlain answer, no block.`,
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.finalMessage?.text, "Plain answer, no block.");
		}));

	// R-F004: agy's own permission prompt is never answered by a parent message.
	it("refuses to type into a pane that waits on agy's own prompt", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			provider.scriptInspection(handle.surfaceId!, {
				kind: "present",
				agentStatus: "blocked",
				observedAt: Date.now(),
			});
			await assert.rejects(
				adapter.sendInput(handle, "yes"),
				/waiting on its own prompt in pane fake-surface-1; the message was not sent/,
			);
			assert.deepEqual(provider.commands(handle.surfaceId!), []);
			await adapter.kill(handle);
		}));

	// R-F006: a failed start keeps its reason.
	it("relays the pane's last lines when agy exits non-zero", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			provider.appendScreen(
				handle.surfaceId!,
				"Error: authentication required\n__SUBAGENT_DONE_1__",
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.exitCode, 1);
			assert.match(evidence.exitOutput ?? "", /authentication required/);
		}));

	// R-F007: agy started without a prompt never stops on its own.
	it("refuses an agy resume without a message", async () =>
		using(async ({ adapter, spawn, finished }) => {
			const first = await spawn("x");
			await adapter.awaitCompletion(first, wait());
			await Promise.all(finished);
			await assert.rejects(
				adapter.resume({ name: "r", sessionId: first.sessionId }),
				/An agy resume needs a message/,
			);
			await assert.rejects(
				adapter.resume({
					name: "r",
					sessionId: first.sessionId,
					message: " \n",
				}),
				/An agy resume needs a message/,
			);
		}));

	it("starts a symlinked cwd with the exact trusted workspace spelling", () =>
		using(async ({ world, scripts, spawn, finished }) => {
			const target = join(world.root, "trusted project");
			const alias = join(world.root, "alias");
			mkdirSync(target);
			symlinkSync(target, alias, "dir");
			await spawn("ok", {
				resolvedLaunch: { cwd: alias, runtimePlan: plan() },
			});
			await Promise.all(finished);
			const { args } = world.launches()[0];
			const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
			assert.deepEqual(settings.trustedWorkspaces, [target]);
			assert.ok(
				scripts[0].command.startsWith(`cd '${target}' && `),
				scripts[0].command,
			);
		}));

	// R-F008: a role's cwd applies as it does for a Pi child.
	it("starts in the role's cwd, relative to the agent dir", async () =>
		using(async ({ adapter, world, scripts }) => {
			const agentDir = join(world.root, "agent");
			mkdirSync(join(agentDir, "work"), { recursive: true });
			const rooted = new AgyHarnessAdapter({
				...adapter["options"],
				parent: { ...adapter["options"].parent, agentDir },
			});
			const handle = await rooted.spawn({
				name: "role",
				task: "t",
				cwd: world.root,
				sessionId: "parent",
				role: {
					name: "",
					version: "1",
					description: "",
					systemPrompt: "",
					allowedTools: [],
				},
				resolvedLaunch: { runtimePlan: plan(), roleCwd: "work" },
			});
			assert.equal(handle.cwd, join(agentDir, "work"));
			assert.match(
				scripts.at(-1)!.command,
				new RegExp(`^cd '${join(agentDir, "work")}' &&`),
			);
			await rooted.kill(handle);
		}));
	// RR2-F001: a new root conversation (model switch, /fork, a resume that
	// lands on a new id) is the run's conversation from then on.
	it("follows a new root conversation to its answer", async () =>
		using(async ({ adapter, spawn, finished, world }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await Promise.all(finished);
			const run = handle.sessionId;
			writeFileSync(
				sessionRecordFile(run),
				JSON.stringify({ conversationId: "root-1" }),
			);
			const fresh = join(world.root, "new.jsonl");
			writeFileSync(
				fresh,
				`${JSON.stringify({ type: "USER_INPUT", content: "x" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("on the new conversation") })}\n`,
			);
			// The stop record is newer than the session record.
			setTimeout(() => {
				writeFileSync(
					stopRecordFile(run),
					JSON.stringify({ conversationId: "new-2", transcriptPath: fresh }),
				);
				writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			}, 50);
			const evidence = await adapter.awaitCompletion(
				handle,
				AbortSignal.timeout(8_000),
			);
			assert.equal(evidence.finalMessage?.text, "on the new conversation");
			assert.equal(readAgyRunFile(run)?.conversationId, "new-2");
		}));

	// RR2-F001: whatever the records say, a pane that is gone ends the run.
	it("settles the run and frees its slot when the pane closes", async () =>
		using(async ({ adapter, spawn, finished, provider, slots }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await Promise.all(finished);
			const run = handle.sessionId;
			writeFileSync(
				sessionRecordFile(run),
				JSON.stringify({ conversationId: "root-1" }),
			);
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({
					conversationId: "sub-7",
					rootConversationId: "root-1",
				}),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			setTimeout(() => provider.closeSurface(handle.surfaceId!), 300);
			const evidence = await adapter.awaitCompletion(
				handle,
				AbortSignal.timeout(8_000),
			);
			assert.equal(evidence.reason, "error");
			assert.equal(evidence.errorSource, "host");
			assert.match(evidence.errorMessage ?? "", /pane disappeared/);
			assert.deepEqual(readdirSync(slots), []);
		}));

	// RR2-F002: a resume's message is a parent message like any other.
	it("leads and folds a resume message as a parent message", async () =>
		using(async ({ adapter, spawn, finished, world, env }) => {
			const first = await spawn("x");
			await adapter.awaitCompletion(first, wait());
			await Promise.all(finished);
			env({ FAKE_AGY_REPLY: report("ok") });
			const resumed = await adapter.resume({
				name: "r",
				sessionId: first.sessionId,
				message: "/logout\nnow",
			});
			await adapter.awaitCompletion(resumed, wait());
			const args = world.launches()[1].args;
			assert.match(
				args[args.indexOf("-i") + 1],
				/^Parent: \/logout now\n\n\(End this turn with a /,
			);
		}));

	// RR2-F005: an unreadable pane state is not a pane free to type into.
	it("refuses to type when the pane state cannot be read", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			provider.scriptInspection(handle.surfaceId!, {
				kind: "unavailable",
				error: "herdr timed out",
			});
			await assert.rejects(
				adapter.sendInput(handle, "go"),
				/could not read the state of pane fake-surface-1; the message was not sent/,
			);
			const inspect = provider.inspectSurface.bind(provider);
			provider.inspectSurface = async () => {
				throw new Error("socket gone");
			};
			await assert.rejects(
				adapter.sendInput(handle, "go"),
				/could not read the state of pane fake-surface-1; the message was not sent/,
			);
			provider.inspectSurface = inspect;
			assert.deepEqual(provider.commands(handle.surfaceId!), []);
			await adapter.kill(handle);
		}));
	// learn(): the newer record names the run's conversation, also when the
	// newer one is a session start.
	it("follows a session start written after the stop record", async () =>
		using(async ({ adapter, spawn, finished, world }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await Promise.all(finished);
			const run = handle.sessionId;
			const transcript = (name: string, reply: string) => {
				const file = join(world.root, `${name}.jsonl`);
				writeFileSync(
					file,
					`${JSON.stringify({ type: "USER_INPUT", content: "x" })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: report(reply) })}\n`,
				);
				return file;
			};
			const old = transcript("old", "from the old conversation");
			const fresh = transcript("new", "from the new conversation");
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({ conversationId: "root-1", transcriptPath: old }),
			);
			await new Promise((resolve) => setTimeout(resolve, 30));
			writeFileSync(
				sessionRecordFile(run),
				JSON.stringify({ conversationId: "new-2", transcriptPath: fresh }),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			const evidence = await adapter.awaitCompletion(
				handle,
				AbortSignal.timeout(8_000),
			);
			assert.equal(evidence.finalMessage?.text, "from the new conversation");
			assert.equal(readAgyRunFile(run)?.conversationId, "new-2");
		}));

	// learn(): a record agy wrote inside one of its own subagents never names
	// the run's conversation, even when it is the newest.
	it("never adopts a newer record from one of agy's own subagents", async () =>
		using(async ({ adapter, spawn, finished, world }) => {
			const handle = await spawn("x", {}, { FAKE_AGY_HOOK: "" });
			await Promise.all(finished);
			const run = handle.sessionId;
			const rootTranscript = join(world.root, "root.jsonl");
			writeFileSync(
				rootTranscript,
				`${JSON.stringify({ type: "USER_INPUT", content: "x" })}\n`,
			);
			writeFileSync(
				sessionRecordFile(run),
				JSON.stringify({
					conversationId: "root-1",
					transcriptPath: rootTranscript,
				}),
			);
			await new Promise((resolve) => setTimeout(resolve, 30));
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({
					conversationId: "sub-7",
					rootConversationId: "root-1",
					transcriptPath: join(world.root, "sub.jsonl"),
				}),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			const pending = adapter.awaitCompletion(
				handle,
				AbortSignal.timeout(8_000),
			);
			let learned: string | undefined;
			for (let tries = 0; tries < 100 && !learned; tries++) {
				await new Promise((resolve) => setTimeout(resolve, 20));
				learned = readAgyRunFile(run)?.conversationId;
			}
			assert.equal(learned, "root-1");
			appendFileSync(
				rootTranscript,
				`${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("root result") })}\n`,
			);
			writeFileSync(
				stopRecordFile(run),
				JSON.stringify({
					conversationId: "root-1",
					transcriptPath: rootTranscript,
				}),
			);
			writeFileSync(exitSidecarFile(run), JSON.stringify({ type: "done" }));
			const evidence = await pending;
			assert.equal(evidence.finalMessage?.text, "root result");
			assert.equal(readAgyRunFile(run)?.transcriptPath, rootTranscript);
		}));

	// RR2-F003-4: queued-steer counts belong to one conversation; a resume
	// that lands on a new id does not wait out the steer grace on its Stop.
	it("ends a resume that lands on a new conversation without the steer grace", async () =>
		using(async ({ adapter, spawn, finished, world, env }) => {
			const first = await spawn("x");
			await adapter.awaitCompletion(first, wait());
			await Promise.all(finished);
			env({ FAKE_AGY_HOOK: "" });
			const resumed = await adapter.resume({
				name: "r",
				sessionId: first.sessionId,
				message: "Use A.",
			});
			await Promise.all(finished);
			const fresh = join(world.root, "landed.jsonl");
			writeFileSync(
				fresh,
				`${JSON.stringify({ type: "USER_INPUT", content: "Parent: Use A." })}\n${JSON.stringify({ type: "PLANNER_RESPONSE", content: report("on the new id") })}\n`,
			);
			writeFileSync(
				stopRecordFile(resumed.sessionId),
				JSON.stringify({ conversationId: "new-2", transcriptPath: fresh }),
			);
			writeFileSync(
				exitSidecarFile(resumed.sessionId),
				JSON.stringify({ type: "done" }),
			);
			const evidence = await adapter.awaitCompletion(
				resumed,
				AbortSignal.timeout(8_000),
			);
			assert.equal(evidence.finalMessage?.text, "on the new id");
			assert.equal(readAgyRunFile(resumed.sessionId)?.conversationId, "new-2");
		}));
});
