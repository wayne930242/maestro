import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	CodexHarnessAdapter,
	type CodexSpawnOptions,
} from "../../maestro/adapters/codex/codex-harness-adapter.ts";
import {
	codexEventsFile,
	readCodexRunFile,
} from "../../maestro/adapters/codex/protocol.ts";
import type { PiLaunchOperations } from "../../maestro/adapters/pi/launch-operations.ts";
import { AcquisitionUncertainError } from "../../maestro/core/surface-provider.ts";
import { SupervisionCoordinator } from "../../maestro/core/supervision.ts";
import { FileWakeRegistry } from "../../maestro/core/wake.ts";
import type { ResolvedRuntimePlan } from "../../maestro/core/routing.ts";
import type { AgentHandle, Role } from "../../maestro/core/types.ts";
import { FakeSurfaceProvider } from "../../maestro/surfaces/fake/fake-surface-provider.ts";
import { codexWorld, question, type CodexWorld } from "./codex-fixture.ts";

const plan = (
	extra: Partial<ResolvedRuntimePlan> = {},
): ResolvedRuntimePlan => ({
	provider: "codex",
	modelId: "gpt-6.3-astra",
	model: "codex/gpt-6.3-astra",
	thinking: "high",
	modelSource: "request",
	thinkingSource: "parent",
	...extra,
});

const role = (defaults: Role["defaults"] = {}, body = ""): Role => ({
	name: "media-tester",
	version: "1",
	description: "",
	systemPrompt: body,
	allowedTools: ["read"],
	defaults,
});

async function using(
	run: (f: {
		world: CodexWorld;
		provider: FakeSurfaceProvider;
		operations: PiLaunchOperations;
		adapter: CodexHarnessAdapter;
		scripts: { surface: string; command: string; scriptPath: string }[];
		spawn(
			task?: string,
			extra?: Partial<CodexSpawnOptions>,
			env?: NodeJS.ProcessEnv,
		): Promise<AgentHandle>;
		finished: Promise<number | null>[];
		env(next: NodeJS.ProcessEnv): void;
	}) => Promise<void>,
) {
	const world = codexWorld();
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
	const adapter = new CodexHarnessAdapter({
		command: join(world.bin, "codex"),
		surface: provider,
		operations,
		parent: {
			cwd: world.root,
			sessionId: "parent",
			sessionDir: join(world.root, "sessions"),
		},
		supervision,
	});
	try {
		await run({
			world,
			provider,
			operations,
			adapter,
			scripts,
			finished,
			env(next) {
				runEnv = next;
			},
			spawn(task = "do it", extra = {}, env = {}) {
				runEnv = env;
				return adapter.spawn({
					name: "Media tester",
					task,
					cwd: world.root,
					sessionId: "parent",
					role: role(),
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
const TASK = "Watch ./clip.mp4 and list every sound with its timestamp.";

describe("codex harness adapter", () => {
	it("runs codex exec read-only in a Herdr pane with the brief on stdin", async () =>
		using(async ({ world, adapter, scripts, spawn, finished }) => {
			const handle = await spawn(
				TASK,
				{
					role: role({}, "Watch and listen; report timestamps."),
				},
				{
					FAKE_CODEX_REPLY: "A red square moves right; a beep at 2.50 s.",
					FAKE_CODEX_THREAD: "01a2-thread",
				},
			);
			assert.equal(handle.harness, "codex");
			assert.match(
				handle.sessionId,
				/codex-runs\/media-tester-.+\.codex\.json$/,
			);
			const [{ command, scriptPath }] = scripts;
			const run = handle.sessionId;
			assert.equal(
				command,
				[
					`cd '${world.root}' && MAESTRO_CODEX_RUN='${run}'`,
					`'${join(world.bin, "codex")}' exec --json --skip-git-repo-check`,
					`-m 'gpt-6.3-astra' -s 'read-only' -c 'approval_policy="never"'`,
					`-C '${world.root}' -o '${run}.last.md' -`,
					`< '${command.match(/< '([^']+\.md)'/)![1]}' > '${run}.events.jsonl';`,
					`maestro_codex_exit=$?;`,
					`printf '%s\\n' "$maestro_codex_exit" > '${run}.code';`,
					`if [ "$maestro_codex_exit" -eq 0 ]; then printf '{"type":"done"}' > '${run}.exit.tmp'; else printf '{"type":"error"}' > '${run}.exit.tmp'; fi;`,
					`mv -f '${run}.exit.tmp' '${run}.exit';`,
					`echo "__SUBAGENT_DONE_\${maestro_codex_exit}__"`,
				].join(" "),
			);
			// The task never reaches the command line, so no process listing shows it.
			assert.doesNotMatch(command, /clip\.mp4|Watch and listen/);
			assert.doesNotMatch(
				command,
				/dangerously|danger-full-access|--ephemeral|model_reasoning_effort/,
			);
			assert.match(
				scriptPath,
				/artifacts\/parent\/subagent-scripts\/media-tester-.+\.sh$/,
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			await Promise.all(finished);
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.exitCode, 0);
			assert.equal(
				evidence.finalMessage?.text,
				"A red square moves right; a beep at 2.50 s.",
			);
			assert.equal(evidence.sessionRef, run);
			const [launch] = world.launches();
			assert.equal(launch.run, run);
			assert.equal(launch.cwd, world.root);
			assert.match(launch.stdin ?? "", /subagent named "Media tester"/);
			assert.match(
				launch.stdin ?? "",
				/Role instructions:\nWatch and listen; report timestamps\./,
			);
			assert.ok(launch.stdin?.endsWith(`Task:\n${TASK}`));
			// The Codex session is kept for a resume.
			assert.equal(readCodexRunFile(run)?.sessionId, "01a2-thread");
			assert.equal(readCodexRunFile(run)?.sandbox, "read-only");
			assert.equal(await adapter.getState(handle), "done");
			assert.equal(adapter.exitCode(handle), 0);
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
				{ FAKE_CODEX_REPLY: `Looked.\n${question("A or B? I recommend A.")}` },
			);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "ping");
			assert.deepEqual(evidence.ping, {
				name: "Media tester",
				message: "A or B? I recommend A.",
			});
		}));

	it("relays Codex's own failure and passes an explicit effort", async () =>
		using(async ({ adapter, spawn, scripts }) => {
			const handle = await spawn(
				"x",
				{
					resolvedLaunch: {
						runtimePlan: plan({ thinking: "max", thinkingSource: "request" }),
					},
				},
				{ FAKE_CODEX_ERROR: "The 'x' model is not supported." },
			);
			assert.match(scripts[0].command, / -c 'model_reasoning_effort="max"' /);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.reason, "error");
			assert.equal(evidence.exitCode, 1);
			assert.equal(evidence.errorMessage, "The 'x' model is not supported.");
			assert.equal(evidence.errorSource, "child");
			assert.equal(evidence.finalMessage, undefined);
		}));

	it("keeps codex's exit code and relays the pane when it failed silently", async () =>
		using(async ({ adapter, spawn, provider, finished }) => {
			const handle = await spawn("x", {}, { FAKE_CODEX_EXIT: "3" });
			provider.appendScreen(
				handle.surfaceId!,
				"fatal: not logged in\n__SUBAGENT_DONE_3__",
			);
			await Promise.all(finished);
			const evidence = await adapter.awaitCompletion(handle, wait());
			assert.equal(evidence.exitCode, 3);
			assert.equal(evidence.errorMessage, undefined);
			assert.match(evidence.exitOutput ?? "", /not logged in/);
		}));

	it("takes a role's workspace-write sandbox, never a wider one", async () =>
		using(async ({ adapter, spawn, scripts, finished }) => {
			const handle = await spawn("x", {
				role: role({ sandbox: "workspace-write" }),
			});
			assert.match(scripts[0].command, / -s 'workspace-write' /);
			await adapter.awaitCompletion(handle, wait());
			await Promise.all(finished);
			assert.equal(
				readCodexRunFile(handle.sessionId)?.sandbox,
				"workspace-write",
			);
			await assert.rejects(
				spawn("x", {
					role: role({
						// SAFETY: a role built outside discovery can carry any string; the adapter must refuse it.
						sandbox: "danger-full-access" as "read-only",
					}),
				}),
				/sandbox must be read-only or workspace-write/,
			);
		}));

	it("refuses a message while codex exec runs, and an interrupt; cancels by closing its pane", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_CODEX_SLEEP_MS: "1500" });
			await assert.rejects(
				adapter.sendInput(handle, "also check audio"),
				/codex exec, which takes no messages while it runs; nothing was sent/,
			);
			assert.deepEqual(provider.commands(handle.surfaceId!), []);
			await assert.rejects(
				adapter.interrupt(handle),
				/no turn to interrupt; cancel it with subagent_cancel/,
			);
			assert.equal(await adapter.confirmTerminated(handle), false);
			await adapter.kill(handle);
			assert.equal(
				(await provider.inspectSurface(handle.surfaceId!)).kind,
				"missing",
			);
			assert.equal(await adapter.confirmTerminated(handle), true);
			assert.throws(
				() => adapter.getRunningChild({ ...handle, id: "nope" }),
				/Unknown codex child/,
			);
		}));

	it("resumes the recorded Codex session in a new pane with the same sandbox", async () =>
		using(async ({ adapter, spawn, scripts, world, finished, env }) => {
			const first = await spawn(
				"x",
				{ role: role({ sandbox: "workspace-write" }) },
				{ FAKE_CODEX_REPLY: question("Which clip?"), FAKE_CODEX_THREAD: "t-1" },
			);
			await adapter.awaitCompletion(first, wait());
			await Promise.all(finished);
			env({ FAKE_CODEX_REPLY: "Checked clip B." });
			const resumed = await adapter.resume({
				name: "Media tester",
				sessionId: first.sessionId,
				message: "Clip B.",
			});
			assert.notEqual(resumed.id, first.id);
			const command = scripts[1].command;
			assert.match(
				command,
				new RegExp(
					`' exec resume --json --skip-git-repo-check -m 'gpt-6.3-astra' -c 'sandbox_mode="workspace-write"' -c 'approval_policy="never"' -o '[^']+\\.last\\.md' 't-1' - < '`,
				),
			);
			assert.doesNotMatch(command, /Clip B/);
			const evidence = await adapter.awaitCompletion(resumed, wait());
			assert.equal(evidence.reason, "done");
			assert.equal(evidence.finalMessage?.text, "Checked clip B.");
			assert.equal(world.launches()[1].stdin, "Clip B.");
			assert.equal(readCodexRunFile(resumed.sessionId)?.sessionId, "t-1");
			await assert.rejects(
				adapter.resume({ name: "r", sessionId: first.sessionId }),
				/A codex resume needs a message/,
			);
		}));

	it("refuses what a codex child cannot do", async () =>
		using(async ({ adapter, spawn, world, operations, provider }) => {
			const refusals: [Partial<CodexSpawnOptions>, RegExp][] = [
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
						resolvedLaunch: {
							runtimePlan: { ...plan(), provider: "agy" },
						},
					},
					/codex\/<model> plan/,
				],
			];
			for (const [extra, pattern] of refusals)
				await assert.rejects(spawn("x", extra), pattern);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: join(world.root, "none.codex.json"),
				}),
				/Not a codex run file/,
			);
			const stale = join(world.root, "stale.codex.json");
			writeFileSync(
				stale,
				JSON.stringify({
					version: 1,
					kind: "maestro-codex-run",
					id: "s",
					name: "s",
					cwd: world.root,
					model: "m",
					sandbox: "read-only",
				}),
			);
			await assert.rejects(
				adapter.resume({ name: "r", message: "go", sessionId: stale }),
				/recorded no Codex session id/,
			);
			// The session id can still be learned from the run's events.
			writeFileSync(
				codexEventsFile(stale),
				`${JSON.stringify({ type: "thread.started", thread_id: "late" })}\n`,
			);
			const late = await adapter.resume({
				name: "r",
				message: "go",
				sessionId: stale,
			});
			assert.match(readFileSync(late.sessionId, "utf8"), /"sessionId":"late"/);
			await adapter.kill(late);
			await assert.rejects(
				adapter.resume({
					name: "r",
					message: "go",
					sessionId: stale,
					tools: ["read"],
				}),
				/no Pi tools/,
			);
			const native = new CodexHarnessAdapter({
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
					role: role(),
					resolvedLaunch: { runtimePlan: plan() },
				}),
				/legacy Herdr pane/,
			);
			assert.deepEqual(
				provider.listSurfaces().filter((s) => s.id !== late.surfaceId),
				[],
			);
			assert.equal(
				new CodexHarnessAdapter({
					...adapter["options"],
					command: join(world.root, "missing"),
				}).isAvailable(),
				false,
			);
			assert.equal(adapter.isAvailable(), true);
		}));

	it("keeps an uncertain dispatch's owner and rolls back a failed one", async () =>
		using(async ({ adapter, spawn, operations, provider }) => {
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
		}));

	it("settles on a closed pane when codex left no exit record", async () =>
		using(async ({ adapter, spawn, provider }) => {
			const handle = await spawn("x", {}, { FAKE_CODEX_SLEEP_MS: "6000" });
			setTimeout(() => provider.closeSurface(handle.surfaceId!), 200);
			const evidence = await adapter.awaitCompletion(
				handle,
				AbortSignal.timeout(8_000),
			);
			assert.equal(evidence.reason, "error");
			assert.equal(evidence.errorSource, "host");
			assert.match(evidence.errorMessage ?? "", /pane disappeared/);
		}));
});
