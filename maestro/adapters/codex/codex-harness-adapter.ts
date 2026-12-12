// weihung fork: codex harness. A subagent whose model is `codex/<model>` runs
// `codex exec` in its own Herdr pane: one non-interactive turn whose prompt
// is piped on stdin (never on the command line, so no process listing shows
// the task), whose `--json` events name the Codex session, and whose `-o`
// file holds the answer. The launch line records the exit code and writes
// the completion sidecar Pi children use, so the parent wakes at once.
//
// Codex owns its login and its tools: no token is read, no Pi tool or skill
// applies, and the sandbox is read-only unless the role asks for
// workspace-write. `approval_policy="never"` keeps that sandbox binding: with
// an approval reviewer configured, Codex would otherwise approve its own
// escalations out of it.
import { randomUUID } from "node:crypto";
import {
	accessSync,
	constants,
	mkdirSync,
	readFileSync,
	statSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type {
	HarnessAdapter,
	ResumeOptions,
	SpawnOptions,
} from "../../core/harness-adapter.ts";
import type {
	AgentHandle,
	AgentState,
	CompletionEvidence,
	SubagentLifecycle,
} from "../../core/types.ts";
import type { SurfaceProvider } from "../../core/surface-provider.ts";
import { isAcquisitionUncertainError } from "../../core/surface-provider.ts";
import type { SupervisionCoordinator } from "../../core/supervision.ts";
import {
	createLifecycle,
	markCompletionDetected,
	observePaneInspection,
} from "../../core/lifecycle.ts";
import {
	CODEX_PROVIDER,
	codexEffort,
	type ResolvedRuntimePlan,
} from "../../core/routing.ts";
import type { AcceptSpec } from "../../core/accept.ts";
import { shellQuote } from "../../core/shell.ts";
import {
	safeName,
	shellComment,
	timestampForFile,
} from "../pi/launch-command.ts";
import { waitForCompletion, type CompletionResult } from "../pi/completion.ts";
import type { PiLaunchOperations } from "../pi/launch-operations.ts";
import {
	EXIT_OUTPUT_READ_TIMEOUT_MS,
	EXIT_OUTPUT_SCREEN_LINES,
	extractExitOutput,
	readWithin,
} from "../pi/exit-output.ts";
import { parseAgyFinal, type AgyFinal } from "../agy/protocol.ts";
import {
	CODEX_RUN_ENV,
	buildCodexBrief,
	codexEventsFile,
	codexExitCodeFile,
	codexExitSidecarFile,
	codexLastMessageFile,
	parseCodexSandbox,
	readCodexEvents,
	readCodexRunFile,
	writeJsonAtomic,
	type CodexRunFile,
} from "./protocol.ts";

/** The adapter's live child: the Pi run record's shape plus Codex's own facts. */
export interface CodexRunningChild {
	harness: "codex";
	launchFailure?: string;
	id: string;
	name: string;
	task: string;
	agent?: string;
	surface: string;
	ownsSurface: boolean;
	startTime: number;
	/** The run file: what the parent records, delivers and resumes as the session. */
	sessionFile: string;
	launchScriptFile: string;
	/** Codex writes no Pi activity file; the path stays absent on disk. */
	activityFile: string;
	interactive: boolean;
	runtimePlan: ResolvedRuntimePlan | undefined;
	cwd: string;
	/** The parent re-runs it after the run; the child runs no check itself. */
	accept?: AcceptSpec;
	lifecycle: SubagentLifecycle;
	/** Codex's session id, once its events named it. */
	codexSessionId?: string;
}

export interface CodexSpawnOptions extends SpawnOptions {
	resolvedLaunch?: {
		runtimePlan: ResolvedRuntimePlan;
		agent?: string;
		cwd?: string;
		roleCwd?: string;
		tools?: string;
	};
	launchIdentity?: { id?: string };
}

export interface CodexHarnessAdapterOptions {
	surface: SurfaceProvider;
	operations: Pick<
		PiLaunchOperations,
		| "createPane"
		| "waitForShellReady"
		| "runScript"
		| "closePane"
		| "nativeExecution"
	>;
	parent: {
		cwd: string;
		invocationCwd?: string;
		/** Where a role's relative cwd resolves, as for a Pi child. */
		agentDir?: string;
		sessionId: string;
		sessionDir: string;
	};
	supervision: SupervisionCoordinator;
	/** The Codex executable; tests point it at a fixture. Default: `codex`. */
	command?: string;
	onObservation?(
		child: CodexRunningChild,
		kind: "pane" | "tick" | "completion" | "state" | "interrupt",
	): void;
}

interface CompletionWait {
	controller: AbortController;
	promise: Promise<CompletionEvidence>;
	waiters: number;
}

export class CodexHarnessAdapter implements HarnessAdapter {
	readonly name = "codex";
	private readonly options: CodexHarnessAdapterOptions;
	private readonly children = new Map<string, CodexRunningChild>();
	private readonly evidence = new Map<string, CompletionEvidence>();
	private readonly waits = new Map<string, CompletionWait>();

	constructor(options: CodexHarnessAdapterOptions) {
		this.options = options;
	}

	isAvailable(): boolean {
		const command = this.options.command ?? "codex";
		const candidates = isAbsolute(command)
			? [command]
			: (process.env.PATH ?? "")
					.split(delimiter)
					.map((directory) => join(directory, command));
		return candidates.some((path) => {
			try {
				accessSync(path, constants.X_OK);
				return statSync(path).isFile();
			} catch {
				return false;
			}
		});
	}

	async spawn(opts: CodexSpawnOptions): Promise<AgentHandle> {
		this.refuseUnsupported(opts);
		const plan = opts.resolvedLaunch?.runtimePlan;
		if (!plan || plan.provider !== CODEX_PROVIDER)
			throw new Error("A codex child needs a resolved codex/<model> plan.");
		const requested = opts.role.defaults?.sandbox ?? "read-only";
		const sandbox = parseCodexSandbox(requested);
		if (!sandbox)
			throw new Error(
				`A codex child's sandbox must be read-only or workspace-write, not ${JSON.stringify(requested)}.`,
			);
		const id = opts.launchIdentity?.id ?? randomUUID();
		const effort = codexEffort(plan);
		const run: CodexRunFile = {
			version: 1,
			kind: "maestro-codex-run",
			id,
			name: opts.name,
			cwd: this.childCwd(opts),
			model: plan.modelId,
			sandbox,
			...(effort && { effort }),
		};
		const brief = buildCodexBrief({
			name: opts.name,
			id,
			task: opts.task,
			instructions: opts.systemPrompt ?? opts.role.systemPrompt,
		});
		return this.launch(run, brief, {
			acquisitionSignal: opts.acquisitionSignal,
			task: opts.task,
			agent: opts.resolvedLaunch ? opts.resolvedLaunch.agent : opts.role.name,
			plan,
			accept: opts.accept,
		});
	}

	/**
	 * As a Pi launch: the request's cwd against the parent's invocation cwd,
	 * else the role's cwd against the agent dir, else the parent's cwd.
	 */
	private childCwd(opts: CodexSpawnOptions): string {
		const parent = this.options.parent;
		const requested = opts.resolvedLaunch ? opts.resolvedLaunch.cwd : opts.cwd;
		const roleCwd = opts.resolvedLaunch
			? opts.resolvedLaunch.roleCwd
			: opts.role.defaults?.cwd;
		const raw = requested ?? roleCwd;
		if (!raw) return parent.cwd;
		if (isAbsolute(raw)) return raw;
		const base =
			requested == null
				? (parent.agentDir ??
					process.env.PI_CODING_AGENT_DIR ??
					join(homedir(), ".pi", "agent"))
				: (parent.invocationCwd ?? parent.cwd);
		return join(base, raw);
	}

	async resume(opts: ResumeOptions): Promise<AgentHandle> {
		if (opts.env && Object.keys(opts.env).length)
			throw new Error("codex children take no environment overrides.");
		if (opts.surface)
			throw new Error("A codex resume opens its own Herdr pane.");
		if (opts.tools)
			throw new Error("codex children have no Pi tools to override.");
		const message = opts.message?.trim();
		if (!message)
			throw new Error(
				"A codex resume needs a message: it is the prompt of the resumed turn.",
			);
		const saved = readCodexRunFile(opts.sessionId);
		if (!saved) throw new Error(`Not a codex run file: ${opts.sessionId}`);
		const sessionId =
			saved.sessionId ??
			readCodexEvents(codexEventsFile(opts.sessionId)).sessionId;
		if (!sessionId)
			throw new Error(
				`codex run ${saved.id} recorded no Codex session id, so it cannot be resumed; launch a new codex run instead.`,
			);
		const run: CodexRunFile = {
			...saved,
			id: randomUUID(),
			name: opts.name,
			sessionId,
		};
		return this.launch(run, message, {
			acquisitionSignal: opts.acquisitionSignal,
			task: opts.message ?? message,
			plan: {
				provider: CODEX_PROVIDER,
				modelId: saved.model,
				model: `${CODEX_PROVIDER}/${saved.model}`,
				thinking: "medium",
				modelSource: "request",
				thinkingSource: "parent",
			},
		});
	}

	private refuseUnsupported(opts: CodexSpawnOptions): void {
		if (opts.env && Object.keys(opts.env).length)
			throw new Error("codex children take no environment overrides.");
		if (opts.worktree || opts.worktreeRequest)
			throw new Error(
				"codex children do not support managed worktrees; create a checkout and pass it as cwd.",
			);
		if (opts.surface)
			throw new Error("A codex child opens its own Herdr pane.");
		const persistent =
			opts.behavior?.persistent ?? opts.role.defaults?.persistent ?? false;
		if (persistent)
			throw new Error("codex children cannot be persistent specialists.");
		if (opts.behavior?.notify)
			throw new Error("codex children cannot send notices.");
		if (opts.session?.mode === "fork")
			throw new Error(
				"A codex child cannot fork the parent's Pi conversation.",
			);
		if (opts.runtime?.fallbacks?.length)
			throw new Error("The run session owns codex fallbacks.");
	}

	private async launch(
		run: CodexRunFile,
		prompt: string,
		details: {
			acquisitionSignal?: AbortSignal;
			task: string;
			agent?: string;
			plan: ResolvedRuntimePlan;
			accept?: AcceptSpec;
		},
	): Promise<AgentHandle> {
		const operations = this.options.operations;
		if (operations.nativeExecution)
			throw new Error(
				"codex children need a legacy Herdr pane; Herdr Core native execution is not supported.",
			);
		details.acquisitionSignal?.throwIfAborted();
		const parent = this.options.parent;
		const artifacts = join(parent.sessionDir, "artifacts", parent.sessionId);
		const base = `${safeName(run.name) || "codex"}-${run.id}`;
		const runFile = join(artifacts, "codex-runs", `${base}.codex.json`);
		let pane: string | undefined;
		try {
			writeJsonAtomic(runFile, run);
			const promptFile = join(
				artifacts,
				"context",
				`${base}-codex-${timestampForFile(false)}.md`,
			);
			mkdirSync(dirname(promptFile), { recursive: true });
			writeFileSync(promptFile, prompt, "utf8");
			pane = await operations.createPane(run.name, run.cwd, {
				signal: details.acquisitionSignal,
			});
			await operations.waitForShellReady(pane);
			details.acquisitionSignal?.throwIfAborted();
			const startTime = Date.now();
			const child: CodexRunningChild = {
				harness: "codex",
				id: run.id,
				name: run.name,
				task: details.task,
				agent: details.agent,
				surface: pane,
				ownsSurface: true,
				startTime,
				sessionFile: runFile,
				launchScriptFile: join(artifacts, "subagent-scripts", `${base}.sh`),
				activityFile: join(artifacts, "codex-runs", `${base}.activity.json`),
				interactive: false,
				runtimePlan: details.plan,
				cwd: run.cwd,
				accept: details.accept,
				lifecycle: createLifecycle(startTime),
				...(run.sessionId && { codexSessionId: run.sessionId }),
			};
			try {
				child.launchScriptFile = await operations.runScript(
					pane,
					this.command(run, runFile, promptFile),
					{
						scriptPath: child.launchScriptFile,
						scriptPreamble: [
							shellComment(`codex subagent launch script for ${run.name}`),
							shellComment(`Run: ${runFile}`),
							shellComment(`Surface: ${pane}`),
						].join("\n"),
					},
				);
			} catch (error) {
				// codex may have started: keep the real owner controlled, never retry.
				if (
					isAcquisitionUncertainError(error) &&
					error.uncertainty.kind === "command-dispatch"
				) {
					child.launchFailure = `Launch outcome uncertain; pane ${pane}; owner retained, no fallback: ${errorText(error)}`;
					return this.track(child);
				}
				throw error;
			}
			return this.track(child);
		} catch (error) {
			if (pane !== undefined)
				try {
					await operations.closePane(pane);
				} catch (rollback) {
					throw new Error(
						`${errorText(error)}; rollback unconfirmed: ${errorText(rollback)}; pane retained: ${pane}`,
						{ cause: error },
					);
				}
			throw error;
		}
	}

	/**
	 * The pane's launch line. The prompt arrives on stdin (`-`), events go to a
	 * file, and after codex exits the line records its exit code, then writes
	 * the completion sidecar and prints the sentinel.
	 */
	private command(
		run: CodexRunFile,
		runFile: string,
		promptFile: string,
	): string {
		const q = shellQuote;
		const config = (key: string, value: string) => [
			"-c",
			q(`${key}=${JSON.stringify(value)}`),
		];
		const codex = [
			q(this.options.command ?? "codex"),
			"exec",
			...(run.sessionId ? ["resume"] : []),
			"--json",
			"--skip-git-repo-check",
			"-m",
			q(run.model),
			// `codex exec resume` takes no -s/-C: the sandbox is set by config
			// and the working directory by the `cd` before it.
			...(run.sessionId
				? config("sandbox_mode", run.sandbox)
				: ["-s", q(run.sandbox)]),
			...config("approval_policy", "never"),
			...(run.effort ? config("model_reasoning_effort", run.effort) : []),
			...(run.sessionId ? [] : ["-C", q(run.cwd)]),
			"-o",
			q(codexLastMessageFile(runFile)),
			...(run.sessionId ? [q(run.sessionId)] : []),
			"-",
			"<",
			q(promptFile),
			">",
			q(codexEventsFile(runFile)),
		].join(" ");
		const exit = codexExitSidecarFile(runFile);
		const pending = `${exit}.tmp`;
		return [
			`cd ${q(run.cwd)} && ${CODEX_RUN_ENV}=${q(runFile)} ${codex};`,
			"maestro_codex_exit=$?;",
			`printf '%s\\n' "$maestro_codex_exit" > ${q(codexExitCodeFile(runFile))};`,
			`if [ "$maestro_codex_exit" -eq 0 ]; then printf '{"type":"done"}' > ${q(pending)}; else printf '{"type":"error"}' > ${q(pending)}; fi;`,
			`mv -f ${q(pending)} ${q(exit)};`,
			`echo "__SUBAGENT_DONE_\${maestro_codex_exit}__"`,
		].join(" ");
	}

	private track(child: CodexRunningChild): AgentHandle {
		this.children.set(child.id, child);
		const handle: AgentHandle = {
			id: child.id,
			name: child.name,
			role: child.agent ?? "",
			harness: this.name,
			cwd: child.cwd,
			startedAt: child.startTime,
			sessionId: child.sessionFile,
			surfaceId: child.surface,
		};
		if (child.launchFailure) handle.launchFailure = child.launchFailure;
		return handle;
	}

	/** The run session's view of the live child. */
	getRunningChild(handle: AgentHandle): CodexRunningChild {
		const child = this.children.get(handle.id);
		if (
			!child ||
			handle.harness !== this.name ||
			handle.sessionId !== child.sessionFile
		)
			throw new Error(`Unknown codex child ${handle.id}`);
		return child;
	}

	async getState(handle: AgentHandle): Promise<AgentState> {
		try {
			if (handle.harness !== this.name) return "unknown";
			if (this.evidence.has(handle.id)) return "done";
			const child = this.getRunningChild(handle);
			const pane = await this.options.surface.inspectSurface(child.surface);
			child.lifecycle = observePaneInspection(
				child.lifecycle,
				pane,
				Date.now(),
			);
			this.options.onObservation?.(child, "state");
			if (pane.kind !== "present") return "unknown";
			switch (pane.agentStatus) {
				case "working":
					return "working";
				case "blocked":
					return "blocked";
				case "idle":
					return "idle";
				default:
					return "unknown";
			}
		} catch {
			return "unknown";
		}
	}

	/** `codex exec` runs one turn to its end; only a cancel stops it early. */
	async interrupt(handle: AgentHandle): Promise<void> {
		const child = this.getRunningChild(handle);
		throw new Error(
			`codex child "${child.name}" runs codex exec, which has no turn to interrupt; cancel it with subagent_cancel, then continue its session with subagent_resume and sessionPath ${child.sessionFile}.`,
		);
	}

	/** Closing the pane ends codex; resolves only once the pane is gone. */
	async kill(handle: AgentHandle): Promise<void> {
		const child = this.getRunningChild(handle);
		let closeError: unknown;
		try {
			await this.options.surface.closeSurface(child.surface);
		} catch (error) {
			closeError = error;
		}
		try {
			await this.options.surface.waitForSurfaceAbsence(child.surface);
		} catch (error) {
			if (closeError === undefined) throw error;
			throw new Error(`${errorText(closeError)}; ${errorText(error)}`);
		}
	}

	async confirmTerminated(handle: AgentHandle): Promise<boolean> {
		try {
			const child = this.getRunningChild(handle);
			const pane = await this.options.surface.inspectSurface(child.surface);
			return pane.kind === "missing";
		} catch {
			return false;
		}
	}

	/** `codex exec` reads its whole prompt before it starts: no steer reaches it. */
	async sendInput(handle: AgentHandle, _text: string): Promise<void> {
		const child = this.getRunningChild(handle);
		if (this.evidence.has(handle.id))
			throw new Error(
				`codex child "${child.name}" already finished; resume it with subagent_resume and sessionPath ${child.sessionFile}.`,
			);
		throw new Error(
			`codex child "${child.name}" runs codex exec, which takes no messages while it runs; nothing was sent. Wait for its result and continue it with subagent_resume and sessionPath ${child.sessionFile}, or cancel it.`,
		);
	}

	async readOutput(handle: AgentHandle, lines?: number): Promise<string> {
		return this.options.surface.readScreen(
			this.getRunningChild(handle).surface,
			lines,
		);
	}

	exitCode(handle: AgentHandle): number | undefined {
		return this.evidence.get(handle.id)?.exitCode;
	}

	async awaitCompletion(
		handle: AgentHandle,
		signal: AbortSignal,
	): Promise<CompletionEvidence> {
		if (signal.aborted)
			throw new Error("Aborted while waiting for subagent to finish");
		const recorded = this.evidence.get(handle.id);
		if (recorded) return recorded;
		const child = this.getRunningChild(handle);
		let wait = this.waits.get(handle.id);
		if (!wait || wait.controller.signal.aborted) {
			const controller = new AbortController();
			const next: CompletionWait = {
				controller,
				waiters: 0,
				promise: this.watch(child, handle, controller.signal).finally(() => {
					if (this.waits.get(handle.id) === next) this.waits.delete(handle.id);
				}),
			};
			this.waits.set(handle.id, next);
			wait = next;
		}
		wait.waiters++;
		const current = wait;
		let rejectWait!: (error: Error) => void;
		const abort = () =>
			rejectWait(new Error("Aborted while waiting for subagent to finish"));
		return new Promise<CompletionEvidence>((resolve, reject) => {
			rejectWait = reject;
			signal.addEventListener("abort", abort, { once: true });
			current.promise.then(resolve, reject);
		}).finally(() => {
			signal.removeEventListener("abort", abort);
			current.waiters--;
			if (current.waiters === 0) current.controller.abort();
		});
	}

	private async watch(
		child: CodexRunningChild,
		handle: AgentHandle,
		signal: AbortSignal,
	): Promise<CompletionEvidence> {
		const registration = this.options.supervision.register(
			child.sessionFile,
			child.surface,
		);
		try {
			const result = await waitForCompletion(signal, {
				intervalMs: 1000,
				sessionFile: child.sessionFile,
				waitForNextCheck: registration.wait,
				readTerminalTail: async () =>
					this.options.surface.readScreen(child.surface, 5),
				inspectPane: () => registration.inspectPane(),
				onPaneInspection: (pane, at) => {
					child.lifecycle = observePaneInspection(child.lifecycle, pane, at);
					this.options.onObservation?.(child, "pane");
				},
				onTick: () => {
					this.markProgress(child);
					this.options.onObservation?.(child, "tick");
				},
			});
			const evidence = await this.collect(child, result);
			this.evidence.set(handle.id, evidence);
			child.lifecycle = markCompletionDetected(
				child.lifecycle,
				evidence,
				Date.now(),
			);
			this.options.onObservation?.(child, "completion");
			return evidence;
		} finally {
			registration.unregister();
		}
	}

	/** The Codex session id from the events, kept in the run file for resume. */
	private learn(child: CodexRunningChild): void {
		if (child.codexSessionId) return;
		const sessionId = readCodexEvents(
			codexEventsFile(child.sessionFile),
		).sessionId;
		if (!sessionId) return;
		child.codexSessionId = sessionId;
		const run = readCodexRunFile(child.sessionFile);
		if (run)
			try {
				writeJsonAtomic(child.sessionFile, { ...run, sessionId });
			} catch {
				/* resume reads the events too */
			}
	}

	/** The run file's mtime follows the events, so idle checks see Codex work. */
	private markProgress(child: CodexRunningChild): void {
		this.learn(child);
		try {
			const worked = statSync(codexEventsFile(child.sessionFile)).mtime;
			if (worked > statSync(child.sessionFile).mtime)
				utimesSync(child.sessionFile, new Date(), worked);
		} catch {
			/* progress display only */
		}
	}

	private async collect(
		child: CodexRunningChild,
		result: CompletionResult,
	): Promise<CompletionEvidence> {
		this.learn(child);
		const code = readExitCode(codexExitCodeFile(child.sessionFile));
		// Without the launch line's record codex never reported an end (the
		// pane closed, a cancel): the host's evidence stands.
		if (code === undefined) return { ...result, sessionRef: child.sessionFile };
		const events = readCodexEvents(codexEventsFile(child.sessionFile));
		const evidence: CompletionEvidence = {
			reason: code === 0 ? "done" : "error",
			exitCode: code,
			sessionRef: child.sessionFile,
		};
		if (code !== 0) {
			if (events.failure) {
				evidence.errorMessage = events.failure;
				evidence.errorSource = "child";
				return evidence;
			}
			// codex failed before it reported why (login, flags, cwd): relay its
			// last lines, as a Pi child's launch failure is relayed.
			const screen = await readWithin(
				() =>
					this.options.surface.readScreen(
						child.surface,
						EXIT_OUTPUT_SCREEN_LINES,
					),
				EXIT_OUTPUT_READ_TIMEOUT_MS,
			);
			const exitOutput =
				screen === undefined
					? undefined
					: extractExitOutput(screen, child.launchScriptFile);
			if (exitOutput) evidence.exitOutput = exitOutput;
			return evidence;
		}
		const message = readText(codexLastMessageFile(child.sessionFile));
		if (!message) return evidence;
		const final: AgyFinal = parseAgyFinal(message);
		if (final.kind === "question")
			return {
				...evidence,
				reason: "ping",
				ping: { name: child.name, message: final.body },
			};
		evidence.finalMessage = {
			text: final.kind === "report" ? final.body : message,
		};
		return evidence;
	}
}

function readExitCode(file: string): number | undefined {
	const text = readText(file);
	return text !== undefined && /^\d+$/.test(text)
		? Number.parseInt(text, 10)
		: undefined;
}

function readText(file: string): string | undefined {
	try {
		const text = readFileSync(file, "utf8").trim();
		return text || undefined;
	} catch {
		return undefined;
	}
}

function errorText(error: any): string {
	return error instanceof Error ? error.message : String(error);
}
