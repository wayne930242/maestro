// weihung fork: agy harness. A subagent whose model is `agy/<model>` runs the
// unmodified Antigravity CLI in its own Herdr pane. The parent reaches it only
// through Herdr (typing into the pane); it answers in a fixed report or
// question block that the parent reads from its transcript at the Stop hook's
// completion sidecar, or from the pane when the hook recorded nothing.
//
// Terms of service (Antigravity §6) shape what is NOT here: agy owns its login
// (no token is read or forwarded), it gets one whole task per run (no Pi model
// drives it turn by turn), its system prompt is never replaced (the brief is
// its first user message), and at most AGY_MAX_CHILDREN run at once.
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { accessSync, constants, mkdirSync, realpathSync, statSync, utimesSync, writeFileSync, } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { isAcquisitionUncertainError } from "../../core/surface-provider.js";
import { createLifecycle, markCompletionDetected, markInterruptRequested, observePaneInspection, } from "../../core/lifecycle.js";
import { AGY_PROVIDER, agyEffort, } from "../../core/routing.js";
import { shellQuote } from "../../core/shell.js";
import { safeName, shellComment, timestampForFile, } from "../pi/launch-command.js";
import { waitForCompletion } from "../pi/completion.js";
import { AGY_PANE_ENV, AGY_RUN_ENV, QUESTION_BEGIN, REPORT_BEGIN, buildAgyBrief, flattenSteer, parseAgyFinal, parsePaneFinal, readAgyRecord, readAgyRunFile, readAgyTranscript, sessionRecordFile, stopRecordFile, writeJsonAtomic, } from "./protocol.js";
import { EXIT_OUTPUT_READ_TIMEOUT_MS, EXIT_OUTPUT_SCREEN_LINES, extractExitOutput, readWithin, } from "../pi/exit-output.js";
import { acquireAgySlot } from "./slots.js";
/** How long a done turn waits for a queued steer's turn to start. */
const STEER_GRACE_MS = 60_000;
/** Pane lines the fallback reads when the hook left no transcript. */
const PANE_FALLBACK_LINES = 400;
export class AgyHarnessAdapter {
    name = "agy";
    options;
    children = new Map();
    slots = new Map();
    evidence = new Map();
    waits = new Map();
    constructor(options) {
        this.options = options;
    }
    isAvailable() {
        const command = this.options.command ?? "agy";
        const candidates = isAbsolute(command)
            ? [command]
            : (process.env.PATH ?? "")
                .split(delimiter)
                .map((directory) => join(directory, command));
        return candidates.some((path) => {
            try {
                accessSync(path, constants.X_OK);
                return statSync(path).isFile();
            }
            catch {
                return false;
            }
        });
    }
    async spawn(opts) {
        this.refuseUnsupported(opts);
        const plan = opts.resolvedLaunch?.runtimePlan;
        if (!plan || plan.provider !== AGY_PROVIDER)
            throw new Error("An agy child needs a resolved agy/<model> plan.");
        const id = opts.launchIdentity?.id ?? randomUUID();
        const cwd = this.childCwd(opts);
        const run = {
            version: 1,
            kind: "maestro-agy-run",
            id,
            name: opts.name,
            cwd,
            model: plan.modelId,
            ...(agyEffort(plan) && { effort: agyEffort(plan) }),
        };
        const brief = buildAgyBrief({ name: opts.name, id, task: opts.task });
        return this.launch(run, brief, {
            acquisitionSignal: opts.acquisitionSignal,
            task: opts.task,
            lastSent: opts.task
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .at(-1),
            agent: opts.resolvedLaunch ? opts.resolvedLaunch.agent : opts.role.name,
            plan,
            accept: opts.accept,
            expectedUserInputs: 1,
        });
    }
    /**
     * As a Pi launch: the request's cwd against the parent's invocation cwd,
     * else the role's cwd against the agent dir, else the parent's cwd.
     */
    childCwd(opts) {
        const parent = this.options.parent;
        const requested = opts.resolvedLaunch ? opts.resolvedLaunch.cwd : opts.cwd;
        const roleCwd = opts.resolvedLaunch
            ? opts.resolvedLaunch.roleCwd
            : opts.role.defaults?.cwd;
        const raw = requested ?? roleCwd;
        if (!raw)
            return parent.cwd;
        if (isAbsolute(raw))
            return raw;
        const base = requested == null
            ? (parent.agentDir ??
                process.env.PI_CODING_AGENT_DIR ??
                join(homedir(), ".pi", "agent"))
            : (parent.invocationCwd ?? parent.cwd);
        return join(base, raw);
    }
    async resume(opts) {
        if (opts.env && Object.keys(opts.env).length)
            throw new Error("agy children take no environment overrides.");
        if (opts.surface)
            throw new Error("An agy resume opens its own Herdr pane.");
        if (opts.tools)
            throw new Error("agy children have no Pi tools to override.");
        // Started without a prompt, agy waits for typing and never stops by itself.
        const message = flattenSteer(opts.message ?? "");
        if (!message)
            throw new Error("An agy resume needs a message: agy started without one waits for input and never ends the run.");
        const saved = readAgyRunFile(opts.sessionId);
        if (!saved)
            throw new Error(`Not an agy run file: ${opts.sessionId}`);
        const learned = readAgyRecord(sessionRecordFile(opts.sessionId)) ??
            readAgyRecord(stopRecordFile(opts.sessionId));
        const conversationId = saved.conversationId ?? learned?.conversationId;
        if (!conversationId)
            throw new Error(`agy run ${saved.id} recorded no conversation id, so it cannot be resumed; launch a new agy run instead.`);
        const transcriptPath = saved.transcriptPath ?? learned?.transcriptPath;
        const before = transcriptPath
            ? readAgyTranscript(transcriptPath).userInputs
            : 0;
        const id = randomUUID();
        const run = {
            ...saved,
            id,
            name: opts.name,
            conversationId,
            ...(transcriptPath && { transcriptPath }),
        };
        const reminder = `(End this turn with a ${REPORT_BEGIN} or ${QUESTION_BEGIN} block, as before.)`;
        return this.launch(run, `${message}\n\n${reminder}`, {
            acquisitionSignal: opts.acquisitionSignal,
            task: opts.message ?? message,
            lastSent: reminder,
            plan: {
                provider: AGY_PROVIDER,
                modelId: saved.model,
                model: `${AGY_PROVIDER}/${saved.model}`,
                thinking: "medium",
                modelSource: "request",
                thinkingSource: "parent",
            },
            expectedUserInputs: before + 1,
        });
    }
    refuseUnsupported(opts) {
        if (opts.env && Object.keys(opts.env).length)
            throw new Error("agy children take no environment overrides.");
        if (opts.worktree || opts.worktreeRequest)
            throw new Error("agy children do not support managed worktrees; create a checkout and pass it as cwd.");
        if (opts.surface)
            throw new Error("An agy child opens its own Herdr pane.");
        const persistent = opts.behavior?.persistent ?? opts.role.defaults?.persistent ?? false;
        if (persistent)
            throw new Error("agy children cannot be persistent specialists.");
        if (opts.behavior?.notify)
            throw new Error("agy children cannot send notices.");
        if (opts.session?.mode === "fork")
            throw new Error("An agy child cannot fork the parent's Pi conversation.");
        if (opts.runtime?.fallbacks?.length)
            throw new Error("The run session owns agy fallbacks.");
    }
    async launch(run, prompt, details) {
        const operations = this.options.operations;
        if (operations.nativeExecution)
            throw new Error("agy children need a legacy Herdr pane; Herdr Core native execution is not supported.");
        details.acquisitionSignal?.throwIfAborted();
        const parent = this.options.parent;
        const artifacts = join(parent.sessionDir, "artifacts", parent.sessionId);
        const base = `${safeName(run.name) || "agy"}-${run.id}`;
        const runFile = join(artifacts, "agy-runs", `${base}.agy.json`);
        const slot = acquireAgySlot(this.options.slotDirectory, runFile, {
            max: this.options.maxChildren,
        });
        let pane;
        let child;
        try {
            const model = await agyModel(this.options.command ?? "agy", run.model, details.acquisitionSignal);
            writeJsonAtomic(runFile, run);
            const promptFile = join(artifacts, "context", `${base}-agy-${timestampForFile(false)}.md`);
            mkdirSync(dirname(promptFile), { recursive: true });
            writeFileSync(promptFile, prompt, "utf8");
            pane = await operations.createPane(run.name, run.cwd, {
                signal: details.acquisitionSignal,
            });
            await operations.waitForShellReady(pane);
            details.acquisitionSignal?.throwIfAborted();
            const startTime = Date.now();
            child = {
                harness: "agy",
                requestedModelId: model.id,
                id: run.id,
                name: run.name,
                task: details.task,
                agent: details.agent,
                surface: pane,
                ownsSurface: true,
                startTime,
                sessionFile: runFile,
                launchScriptFile: join(artifacts, "subagent-scripts", `${base}.sh`),
                activityFile: join(artifacts, "agy-runs", `${base}.activity.json`),
                interactive: true,
                runtimePlan: details.plan,
                cwd: run.cwd,
                accept: details.accept,
                lifecycle: createLifecycle(startTime),
                expectedUserInputs: details.expectedUserInputs,
                ...(details.lastSent && { lastSent: details.lastSent }),
                ...(run.conversationId && { conversationId: run.conversationId }),
                ...(run.transcriptPath && { transcriptPath: run.transcriptPath }),
            };
            const trustedCwd = realpathSync.native(run.cwd);
            const command = this.command(run, runFile, pane, promptFile, trustedCwd, model);
            try {
                child.launchScriptFile = await operations.runScript(pane, command, {
                    scriptPath: child.launchScriptFile,
                    scriptPreamble: [
                        shellComment(`agy subagent launch script for ${run.name}`),
                        shellComment(`Run: ${runFile}`),
                        shellComment(`Surface: ${pane}`),
                        shellComment(`trusted ${trustedCwd} at launch`),
                    ].join("\n"),
                });
            }
            catch (error) {
                // agy may have started: keep the real owner controlled, never retry.
                if (isAcquisitionUncertainError(error) &&
                    error.uncertainty.kind === "command-dispatch") {
                    child.launchFailure = `Launch outcome uncertain; pane ${pane}; owner retained, no fallback: ${errorText(error)}`;
                    return this.track(child, slot);
                }
                throw error;
            }
            return this.track(child, slot);
        }
        catch (error) {
            slot.release();
            if (pane !== undefined)
                try {
                    await operations.closePane(pane);
                }
                catch (rollback) {
                    throw new Error(`${errorText(error)}; rollback unconfirmed: ${errorText(rollback)}; pane retained: ${pane}`, { cause: error });
                }
            throw error;
        }
    }
    command(run, runFile, pane, promptFile, trustedCwd, model) {
        const agy = [
            shellQuote(this.options.command ?? "agy"),
            "--settings",
            shellQuote(JSON.stringify({ trustedWorkspaces: [trustedCwd], model: model.label })),
            ...(run.conversationId
                ? ["--conversation", shellQuote(run.conversationId)]
                : []),
            "-i",
            `"$(cat ${shellQuote(promptFile)})"`,
            "--model",
            shellQuote(model.id),
            ...(run.effort ? ["--effort", shellQuote(run.effort)] : []),
        ].join(" ");
        return (`cd ${shellQuote(trustedCwd)} && ` +
            `${AGY_RUN_ENV}=${shellQuote(runFile)} ${AGY_PANE_ENV}=${shellQuote(pane)} ${agy}; ` +
            `echo '__SUBAGENT_DONE_'$?'__'`);
    }
    track(child, slot) {
        this.children.set(child.id, child);
        this.slots.set(child.id, slot);
        const handle = {
            id: child.id,
            name: child.name,
            role: child.agent ?? "",
            harness: this.name,
            cwd: child.cwd,
            startedAt: child.startTime,
            sessionId: child.sessionFile,
            surfaceId: child.surface,
        };
        if (child.launchFailure)
            handle.launchFailure = child.launchFailure;
        return handle;
    }
    /** The run session's view of the live child. */
    getRunningChild(handle) {
        const child = this.children.get(handle.id);
        if (!child ||
            handle.harness !== this.name ||
            handle.sessionId !== child.sessionFile)
            throw new Error(`Unknown agy child ${handle.id}`);
        return child;
    }
    /** Free the child's parallelism slot; idempotent. */
    releaseSlot(handle) {
        this.slots.get(handle.id)?.release();
        this.slots.delete(handle.id);
    }
    /** The slot's release alone, for a close that outlives the run. */
    slotReleaser(handle) {
        const slot = this.slots.get(handle.id);
        return () => slot?.release();
    }
    async getState(handle) {
        try {
            if (handle.harness !== this.name)
                return "unknown";
            if (this.evidence.has(handle.id))
                return "done";
            const child = this.getRunningChild(handle);
            const pane = await this.options.surface.inspectSurface(child.surface);
            child.lifecycle = observePaneInspection(child.lifecycle, pane, Date.now());
            this.options.onObservation?.(child, "state");
            if (pane.kind !== "present")
                return "unknown";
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
        }
        catch {
            return "unknown";
        }
    }
    /** Escape cancels agy's turn; the hook leaves the run open for a steer. */
    async interrupt(handle) {
        const child = this.getRunningChild(handle);
        await this.options.surface.sendKeys(child.surface, "Escape");
        child.lifecycle = markInterruptRequested(child.lifecycle, Date.now());
        this.options.onObservation?.(child, "interrupt");
    }
    /** Closing the pane ends agy; resolves only once the pane is gone. */
    async kill(handle) {
        const child = this.getRunningChild(handle);
        let closeError;
        try {
            await this.options.surface.closeSurface(child.surface);
        }
        catch (error) {
            closeError = error;
        }
        try {
            await this.options.surface.waitForSurfaceAbsence(child.surface);
        }
        catch (error) {
            if (closeError === undefined)
                throw error;
            throw new Error(`${errorText(closeError)}; ${errorText(error)}`);
        }
        this.releaseSlot(handle);
    }
    async confirmTerminated(handle) {
        try {
            const child = this.getRunningChild(handle);
            const pane = await this.options.surface.inspectSurface(child.surface);
            if (pane.kind !== "missing")
                return false;
            this.releaseSlot(handle);
            return true;
        }
        catch {
            return false;
        }
    }
    /** A steer: Herdr types the text into agy's pane and presses Enter. */
    async sendInput(handle, text) {
        const child = this.getRunningChild(handle);
        if (this.evidence.has(handle.id))
            throw new Error(`agy child "${child.name}" already finished; resume it with subagent_resume and sessionPath ${child.sessionFile}.`);
        const line = flattenSteer(text);
        if (!line)
            throw new Error("A steer needs a nonempty message.");
        // agy's own permission prompt is answered in its pane, never by a
        // parent message typed into it.
        // The state is read just before typing; a prompt that opens in the
        // moment between the two still receives the text. Herdr offers no
        // atomic check-and-type, so only an unread state is refused as well.
        let pane;
        try {
            pane = await this.options.surface.inspectSurface(child.surface);
        }
        catch {
            pane = undefined;
        }
        if (pane?.kind !== "present")
            throw new Error(`agy child "${child.name}": could not read the state of pane ${child.surface}; the message was not sent. Send it again once the pane answers.`);
        if (pane.agentStatus === "blocked")
            throw new Error(`agy child "${child.name}" is waiting on its own prompt in pane ${child.surface}; the message was not sent. Its prompt is answered in that pane; send the message again once it is past it.`);
        await this.options.surface.runCommand(child.surface, line);
        child.lastSent = line;
        child.expectedUserInputs++;
    }
    async readOutput(handle, lines) {
        return this.options.surface.readScreen(this.getRunningChild(handle).surface, lines);
    }
    exitCode(handle) {
        return this.evidence.get(handle.id)?.exitCode;
    }
    async awaitCompletion(handle, signal) {
        if (signal.aborted)
            throw new Error("Aborted while waiting for subagent to finish");
        const recorded = this.evidence.get(handle.id);
        if (recorded)
            return recorded;
        const child = this.getRunningChild(handle);
        let wait = this.waits.get(handle.id);
        if (!wait || wait.controller.signal.aborted) {
            const controller = new AbortController();
            const next = {
                controller,
                waiters: 0,
                promise: this.watch(child, handle, controller.signal).finally(() => {
                    if (this.waits.get(handle.id) === next)
                        this.waits.delete(handle.id);
                }),
            };
            this.waits.set(handle.id, next);
            wait = next;
        }
        wait.waiters++;
        const current = wait;
        let rejectWait;
        const abort = () => rejectWait(new Error("Aborted while waiting for subagent to finish"));
        return new Promise((resolve, reject) => {
            rejectWait = reject;
            signal.addEventListener("abort", abort, { once: true });
            current.promise.then(resolve, reject);
        }).finally(() => {
            signal.removeEventListener("abort", abort);
            current.waiters--;
            if (current.waiters === 0)
                current.controller.abort();
        });
    }
    async watch(child, handle, signal) {
        const registration = this.options.supervision.register(child.sessionFile, child.surface);
        try {
            let result;
            for (;;) {
                result = await waitForCompletion(signal, {
                    intervalMs: 1000,
                    sessionFile: child.sessionFile,
                    waitForNextCheck: registration.wait,
                    readTerminalTail: async () => this.options.surface.readScreen(child.surface, 5),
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
                // A completion sidecar written for one of agy's own subagents is
                // not this run's end. Host evidence (the pane gone, agy exited)
                // always is.
                if (result.reason !== "sentinel" &&
                    result.errorSource !== "host" &&
                    this.subagentStop(child))
                    continue;
                if (result.reason !== "done" ||
                    !(await this.steerStarted(child, signal)))
                    break;
            }
            const evidence = await this.collect(child, result);
            this.evidence.set(handle.id, evidence);
            child.lifecycle = markCompletionDetected(child.lifecycle, result, Date.now());
            this.options.onObservation?.(child, "completion");
            this.releaseSlot(handle);
            return evidence;
        }
        finally {
            registration.unregister();
        }
    }
    /**
     * A done turn that came before a queued steer's turn is not the run's end.
     * True when the steer's turn started within the grace period; then the next
     * Stop is awaited instead.
     */
    async steerStarted(child, signal) {
        this.learn(child);
        if (!child.transcriptPath)
            return false;
        const transcript = child.transcriptPath;
        const behind = () => readAgyTranscript(transcript).userInputs < child.expectedUserInputs;
        if (!behind())
            return false;
        const deadline = Date.now() + STEER_GRACE_MS;
        while (Date.now() < deadline) {
            await delay(Math.min(1000, deadline - Date.now()), signal);
            if (!behind())
                return true;
        }
        return false;
    }
    /**
     * Conversation facts from the hook's records, kept in the run file for
     * resume. The newer of the session-start and stop records names the run's
     * conversation: agy may start a new root conversation mid-run (a model
     * switch, /fork, a resume landing on a new id). A record that agy wrote
     * inside one of its own subagents (its root differs) never counts.
     */
    learn(child) {
        const records = [
            sessionRecordFile(child.sessionFile),
            stopRecordFile(child.sessionFile),
        ]
            .map((file) => ({ file, record: readAgyRecord(file) }))
            .filter((entry) => entry.record?.conversationId && !foreign(entry.record))
            .sort((a, b) => modified(a.file) - modified(b.file));
        const record = records.at(-1)?.record;
        if (!record?.conversationId)
            return;
        const transcriptPath = record.transcriptPath ??
            (record.conversationId === child.conversationId
                ? child.transcriptPath
                : undefined);
        if (record.conversationId === child.conversationId &&
            transcriptPath === child.transcriptPath)
            return;
        // Queued-steer counts belong to one conversation: on a switch away from
        // a known one, count from what the new transcript already holds, so its
        // Stop does not wait out the steer grace for inputs sent to the old one.
        if (child.conversationId && record.conversationId !== child.conversationId)
            child.expectedUserInputs = transcriptPath
                ? readAgyTranscript(transcriptPath).userInputs
                : 0;
        child.conversationId = record.conversationId;
        child.transcriptPath = transcriptPath;
        const run = readAgyRunFile(child.sessionFile);
        if (run) {
            const { transcriptPath: _previous, ...rest } = run;
            try {
                writeJsonAtomic(child.sessionFile, {
                    ...rest,
                    conversationId: record.conversationId,
                    ...(transcriptPath && { transcriptPath }),
                });
            }
            catch {
                /* resume reads the hook's records too */
            }
        }
    }
    /** The stop that woke the parent belongs to one of agy's own subagents. */
    subagentStop(child) {
        this.learn(child);
        const stop = readAgyRecord(stopRecordFile(child.sessionFile));
        return !!stop && foreign(stop);
    }
    /** The run file's mtime follows the transcript, so idle checks see agy work. */
    markProgress(child) {
        this.learn(child);
        if (!child.transcriptPath)
            return;
        try {
            const worked = statSync(child.transcriptPath).mtime;
            if (worked > statSync(child.sessionFile).mtime)
                utimesSync(child.sessionFile, new Date(), worked);
        }
        catch {
            /* progress display only */
        }
    }
    async collect(child, result) {
        this.learn(child);
        const transcript = child.transcriptPath
            ? readAgyTranscript(child.transcriptPath)
            : undefined;
        const message = transcript?.finalText;
        if (transcript?.model &&
            transcript.userInputs >= child.expectedUserInputs &&
            child.runtimePlan) {
            const model = `${AGY_PROVIDER}/${transcript.model}`;
            child.runtimePlan = {
                ...child.runtimePlan,
                observed: { model },
                ...(transcript.model !== child.requestedModelId && {
                    runtimeMismatch: `Resolved model ${child.runtimePlan.model} but child reported ${model}`,
                }),
            };
        }
        // The transcript's final message is the answer, block or not; the pane
        // is read only when the transcript has none.
        let final = message ? parseAgyFinal(message) : { kind: "none" };
        if (message === undefined)
            try {
                final = parsePaneFinal(await this.options.surface.readScreen(child.surface, PANE_FALLBACK_LINES), child.lastSent);
            }
            catch {
                /* nothing readable: the exit code stands */
            }
        const evidence = {
            ...result,
            sessionRef: child.sessionFile,
        };
        if (result.reason === "done" && final.kind === "question")
            return {
                ...evidence,
                reason: "ping",
                ping: { name: child.name, message: final.body },
            };
        const text = final.kind === "none" ? message : final.body;
        if (text !== undefined)
            evidence.finalMessage = { text };
        else if (result.exitCode !== 0 && !result.errorMessage) {
            // agy failed before it answered (login, model, cwd): relay its last
            // lines, as a Pi child's launch failure is relayed.
            const screen = await readWithin(() => this.options.surface.readScreen(child.surface, EXIT_OUTPUT_SCREEN_LINES), EXIT_OUTPUT_READ_TIMEOUT_MS);
            const exitOutput = screen === undefined
                ? undefined
                : extractExitOutput(screen, child.launchScriptFile);
            if (exitOutput)
                evidence.exitOutput = exitOutput;
        }
        return evidence;
    }
}
/** The interactive CLI restores settings.model by display name, not by ID. */
async function agyModel(command, requested, signal) {
    const { stdout } = await promisify(execFile)(command, ["models"], {
        timeout: 15_000,
        signal,
        encoding: "utf8",
    });
    for (const line of stdout.split(/\r?\n/)) {
        const [id, label] = line.split("\t");
        if (id && label && (requested === id || requested === label))
            return { id, label };
    }
    throw new Error(`agy models did not list ${JSON.stringify(requested)}; the child was not launched.`);
}
/** Written by agy inside one of its own subagents: not the run's conversation. */
function foreign(record) {
    return (!!record.rootConversationId &&
        record.rootConversationId !== record.conversationId);
}
function modified(file) {
    try {
        return statSync(file).mtimeMs;
    }
    catch {
        return 0;
    }
}
function delay(milliseconds, signal) {
    return new Promise((resolve, reject) => {
        if (signal.aborted)
            return reject(new Error("Aborted while waiting for subagent to finish"));
        const done = () => {
            clearTimeout(timer);
            signal.removeEventListener("abort", done);
            if (signal.aborted)
                reject(new Error("Aborted while waiting for subagent to finish"));
            else
                resolve();
        };
        const timer = setTimeout(done, Math.max(0, milliseconds));
        signal.addEventListener("abort", done, { once: true });
    });
}
function errorText(error) {
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=agy-harness-adapter.js.map