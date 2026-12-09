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
import { accessSync, constants, mkdirSync, statSync, utimesSync, writeFileSync, } from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { isAcquisitionUncertainError } from "../../core/surface-provider.js";
import { createLifecycle, markCompletionDetected, markInterruptRequested, observePaneInspection, } from "../../core/lifecycle.js";
import { AGY_PROVIDER, agyEffort, } from "../../core/routing.js";
import { shellQuote } from "../../core/shell.js";
import { safeName, shellComment, timestampForFile, } from "../pi/launch-command.js";
import { waitForCompletion } from "../pi/completion.js";
import { AGY_PANE_ENV, AGY_RUN_ENV, QUESTION_BEGIN, REPORT_BEGIN, buildAgyBrief, flattenSteer, parseAgyFinal, readAgyRecord, readAgyRunFile, readAgyTranscript, sessionRecordFile, stopRecordFile, writeJsonAtomic, } from "./protocol.js";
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
        const raw = opts.resolvedLaunch ? opts.resolvedLaunch.cwd : opts.cwd;
        const cwd = raw
            ? isAbsolute(raw)
                ? raw
                : join(this.options.parent.invocationCwd ?? this.options.parent.cwd, raw)
            : this.options.parent.cwd;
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
            agent: opts.resolvedLaunch ? opts.resolvedLaunch.agent : opts.role.name,
            plan,
            accept: opts.accept,
            expectedUserInputs: 1,
        });
    }
    async resume(opts) {
        if (opts.env && Object.keys(opts.env).length)
            throw new Error("agy children take no environment overrides.");
        if (opts.surface)
            throw new Error("An agy resume opens its own Herdr pane.");
        if (opts.tools)
            throw new Error("agy children have no Pi tools to override.");
        const saved = readAgyRunFile(opts.sessionId);
        if (!saved)
            throw new Error(`Not an agy run file: ${opts.sessionId}`);
        const learned = readAgyRecord(stopRecordFile(opts.sessionId)) ??
            readAgyRecord(sessionRecordFile(opts.sessionId));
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
        const message = opts.message?.trim()
            ? `${opts.message}\n\n(End this turn with a ${REPORT_BEGIN} or ${QUESTION_BEGIN} block, as before.)`
            : undefined;
        return this.launch(run, message, {
            acquisitionSignal: opts.acquisitionSignal,
            task: opts.message ?? "resumed agy conversation",
            plan: {
                provider: AGY_PROVIDER,
                modelId: saved.model,
                model: `${AGY_PROVIDER}/${saved.model}`,
                thinking: "medium",
                modelSource: "request",
                thinkingSource: "parent",
            },
            expectedUserInputs: before + (message ? 1 : 0),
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
            writeJsonAtomic(runFile, run);
            let promptFile;
            if (prompt !== undefined) {
                promptFile = join(artifacts, "context", `${base}-agy-${timestampForFile(false)}.md`);
                mkdirSync(dirname(promptFile), { recursive: true });
                writeFileSync(promptFile, prompt, "utf8");
            }
            pane = await operations.createPane(run.name, run.cwd, {
                signal: details.acquisitionSignal,
            });
            await operations.waitForShellReady(pane);
            details.acquisitionSignal?.throwIfAborted();
            const startTime = Date.now();
            child = {
                harness: "agy",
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
                ...(run.conversationId && { conversationId: run.conversationId }),
                ...(run.transcriptPath && { transcriptPath: run.transcriptPath }),
            };
            const command = this.command(run, runFile, pane, promptFile);
            try {
                child.launchScriptFile = await operations.runScript(pane, command, {
                    scriptPath: child.launchScriptFile,
                    scriptPreamble: [
                        shellComment(`agy subagent launch script for ${run.name}`),
                        shellComment(`Run: ${runFile}`),
                        shellComment(`Surface: ${pane}`),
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
    command(run, runFile, pane, promptFile) {
        const agy = [
            shellQuote(this.options.command ?? "agy"),
            ...(run.conversationId
                ? ["--conversation", shellQuote(run.conversationId)]
                : []),
            ...(promptFile ? ["-i", `"$(cat ${shellQuote(promptFile)})"`] : []),
            "--model",
            shellQuote(run.model),
            ...(run.effort ? ["--effort", shellQuote(run.effort)] : []),
        ].join(" ");
        return (`cd ${shellQuote(run.cwd)} && ` +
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
        await this.options.surface.runCommand(child.surface, line);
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
    /** Conversation facts from the hook's records, kept in the run file for resume. */
    learn(child) {
        const record = readAgyRecord(stopRecordFile(child.sessionFile)) ??
            readAgyRecord(sessionRecordFile(child.sessionFile));
        if (!record)
            return;
        const conversationId = record.conversationId ?? child.conversationId;
        const transcriptPath = record.transcriptPath ?? child.transcriptPath;
        if (conversationId === child.conversationId &&
            transcriptPath === child.transcriptPath)
            return;
        child.conversationId = conversationId;
        child.transcriptPath = transcriptPath;
        const run = readAgyRunFile(child.sessionFile);
        if (run)
            try {
                writeJsonAtomic(child.sessionFile, {
                    ...run,
                    ...(conversationId && { conversationId }),
                    ...(transcriptPath && { transcriptPath }),
                });
            }
            catch {
                /* resume reads the hook's records too */
            }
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
        let message = child.transcriptPath
            ? readAgyTranscript(child.transcriptPath).finalText
            : undefined;
        let final = message ? parseAgyFinal(message) : { kind: "none" };
        if (final.kind === "none") {
            // No hook record or no block in it: read what the pane shows.
            try {
                const screen = await this.options.surface.readScreen(child.surface, PANE_FALLBACK_LINES);
                const fromPane = parseAgyFinal(screen);
                if (fromPane.kind !== "none") {
                    final = fromPane;
                    message = undefined;
                }
            }
            catch {
                /* the transcript's text, if any, stands */
            }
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
        return evidence;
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