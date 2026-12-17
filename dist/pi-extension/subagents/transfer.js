import { projectTrackedRuns, } from "../../maestro/core/tracked-runs.js";
import { isNonEmptyString, isRecord, } from "../../maestro/core/config/type-guards.js";
import { piRunInventory } from "../../maestro/runtime/pi-run-session.js";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const refuse = (reason) => ({ ok: false, reason });
const receipt = (attempt) => ({
    ok: true,
    runs: attempt.runs.map((run) => ({ ...run })),
});
function identity(sm) {
    const id = sm?.getSessionId?.(), file = sm?.getSessionFile?.();
    return isNonEmptyString(id) && isNonEmptyString(file)
        ? { id, file }
        : undefined;
}
function same(a, b) {
    return !!a && a.id === b?.id && a.file === b.file;
}
/** One registration per Pi load. Never use a session name, header or copied transcript as a grant. */
export function registerTransfer(pi, runtime, parent, pause, resume) {
    const state = (runtime.transfer ??= {
        controllers: new WeakMap(),
        used: new Set(),
        calls: 0,
    });
    const load = Symbol();
    let current;
    let context;
    let ready = false;
    let retired = false;
    const rows = runtime.runningSubagents;
    const currentLoad = () => !retired && runtime.pi === pi;
    const live = () => ready && currentLoad() && same(current, identity(context?.sessionManager));
    const owns = (owner) => same(current, owner) && live();
    function inventory(source, offer) {
        const session = runtime.session;
        const owned = session && piRunInventory(session);
        if (!session || !owned)
            return "Pi run owner unavailable";
        // Once frozen, a fallback can be waiting for context (but cannot spawn).
        if (state.calls ||
            (!offer && owned.acquiring) ||
            runtime.persistentReservations?.size)
            return "A command or child acquisition is still in progress";
        if (offer &&
            (offer.remaining.size !== rows.size ||
                [...offer.remaining].some(([id, row]) => rows.get(id) !== row)))
            return "The prepared run inventory changed";
        // A partial flush can leave a delivered row in the kernel until its next microtask.
        const records = owned.records.filter((row) => !offer || row.lifecycle.delivery !== "delivered");
        if (records.length !== rows.size ||
            records.some((r) => rows.get(r.id) !== r))
            return "Untracked run or legacy presentation row";
        for (const [id, row] of rows) {
            if (row.persistent || row.lifecycle.delivery !== "pending")
                return `Unsupported persistent or retired run ${id}`;
            const key = session.getControlTaskId(id);
            const task = key && session.getTask(key);
            if (!key ||
                !task ||
                !same(state.controllers.get(task), source) ||
                session.getHandle(key)?.sessionId !== row.sessionFile)
                return `No verified controller for run ${id}`;
        }
    }
    function prepared(offer) {
        return {
            ok: true,
            runs: offer.runs.map((run) => ({ ...run })),
            // Pi invalidates the source API before calling newSession.setup(sm).
            bind(sm) {
                const to = identity(sm), stage = offer.stage;
                if (state.pending !== offer ||
                    !to ||
                    to.file === offer.from.file ||
                    to.id === offer.from.id)
                    throw new Error("Invalid Maestro transfer destination");
                if (stage.kind === "bound" && same(stage.to, to))
                    return;
                if (stage.kind !== "detached" ||
                    (stage.target !== undefined && stage.target !== to.file))
                    throw new Error("Maestro transfer does not match session teardown");
                offer.stage = { kind: "bound", to };
            },
        };
    }
    function release(offer, owner) {
        if (offer.flushing)
            return refuse("Transfer delivery already in progress");
        offer.flushing = true;
        try {
            for (const [id, send] of offer.outbox) {
                send(pi);
                offer.outbox.delete(id);
                offer.remaining.delete(id);
            }
        }
        catch {
            return refuse("Host rejected a queued child event; retry this transfer");
        }
        finally {
            offer.flushing = false;
        }
        const { id, from, runs } = offer;
        if (offer.stage.kind === "claimed") {
            for (const run of runs) {
                const key = runtime.session.getControlTaskId(run.id);
                const task = key && runtime.session.getTask(key);
                if (task)
                    state.controllers.set(task, owner);
            }
            state.active = { id, from, runs, to: owner };
        }
        else
            state.aborted = { id, from, runs };
        state.pending = undefined;
        resume(context);
        return receipt(offer);
    }
    function answer(q) {
        if (!parent || q.v !== 1 || q.mode !== "rotate" || !current || !live())
            return refuse("No live Pi parent for rotation");
        const id = isNonEmptyString(q.transferId)
            ? q.transferId.toLowerCase()
            : undefined;
        if (q.op !== "probe" && (!id || !uuid.test(id)))
            return refuse("Expected a UUIDv4 transfer id");
        const pending = state.pending;
        if (q.op === "probe" || q.op === "prepare") {
            if (q.from !== current.file || q.to !== undefined)
                return refuse("Wrong source session");
            if (pending) {
                if (q.op === "prepare" &&
                    pending.sourceLoad === load &&
                    pending.stage.kind === "prepared" &&
                    pending.id === id &&
                    owns(pending.from))
                    return prepared(pending);
                return refuse("Another transfer is unresolved");
            }
            if (!runtime.liveApi || (id && state.used.has(id)))
                return refuse("Inactive owner or stale transfer");
            const reason = inventory(current);
            if (reason)
                return refuse(reason);
            const { runs } = projectTrackedRuns(rows);
            if (q.op === "probe")
                return { ok: true, runs };
            const offer = {
                id: id,
                from: current,
                runs,
                stage: { kind: "prepared" },
                sourceLoad: load,
                remaining: new Map(rows),
                outbox: new Map(),
                flushing: false,
            };
            state.pending = offer;
            state.aborted = undefined;
            state.used.add(offer.id);
            runtime.liveApi = undefined;
            runtime.latestCtx = undefined;
            runtime.reloadGap = true;
            pause();
            return prepared(offer);
        }
        if (q.op === "abort") {
            const attempt = pending ?? state.aborted;
            if (!attempt ||
                attempt.id !== id ||
                q.from !== attempt.from.file ||
                q.to !== undefined ||
                !owns(attempt.from))
                return refuse("Wrong or detached source");
            if (!pending)
                return receipt(attempt);
            if (pending.sourceLoad !== load ||
                (pending.stage.kind !== "prepared" && pending.stage.kind !== "aborting"))
                return refuse("Source no longer controls this attempt");
            pending.stage = { kind: "aborting" };
            return release(pending, current);
        }
        if (q.op !== "claim" && q.op !== "receipt" && q.op !== "activate")
            return refuse("Unknown transfer operation");
        const attempt = pending ?? state.active;
        if (!attempt ||
            attempt.id !== id ||
            attempt.from.file !== q.from ||
            current.file !== q.to)
            return refuse("Stale transfer or wrong destination");
        if (!pending)
            return state.active && owns(state.active.to)
                ? receipt(state.active)
                : refuse("Wrong active owner");
        const stage = pending.stage;
        if ((stage.kind !== "verified" && stage.kind !== "claimed") ||
            !owns(stage.to))
            return refuse("Destination has not been verified");
        const reason = inventory(pending.from, pending);
        if (reason)
            return refuse(reason);
        if (q.op === "claim")
            pending.stage = { kind: "claimed", to: current };
        if (pending.stage.kind !== "claimed")
            return refuse("Transfer has not been claimed");
        return q.op === "activate" ? release(pending, current) : receipt(pending);
    }
    const off = pi.events.on("maestro:transfer", (raw) => {
        // SAFETY: answer checks the version, operation and every identity before use.
        const q = raw;
        if (!isRecord(raw) || !currentLoad())
            return;
        try {
            q.out = answer(q);
        }
        catch {
            q.out = refuse("Unable to verify Maestro transfer");
        }
    });
    return {
        onSpawned(task) {
            if (current &&
                !state.controllers.has(task) &&
                (!task.session?.parentSessionId ||
                    task.session.parentSessionId === current.id))
                state.controllers.set(task, current);
        },
        enter(ctx) {
            if ((state.used.size > 0 && !currentLoad()) ||
                state.pending ||
                (state.active &&
                    (!owns(state.active.to) ||
                        (ctx && !same(identity(ctx.sessionManager), current)))))
                throw new Error("Maestro transfer: this session does not have control");
            state.calls++;
            return () => {
                state.calls--;
            };
        },
        start(ctx) {
            if (!currentLoad())
                return false;
            ready = false;
            current = identity(ctx.sessionManager);
            context = ctx;
            const offer = state.pending;
            if (offer)
                return false;
            if (state.active && !same(current, state.active.to)) {
                // A receipt names only the carried runs. The successor may have
                // launched more since then; a plain switch inherits none of them.
                const owned = runtime.session && piRunInventory(runtime.session);
                if (rows.size ||
                    state.calls ||
                    !owned ||
                    owned.acquiring ||
                    owned.records.length)
                    return false;
                state.active = undefined;
            }
            return true;
        },
        ready(event, ctx) {
            if (!currentLoad() || context !== ctx)
                return;
            const offer = state.pending;
            if (offer &&
                !offer.sourceLoad &&
                event.reason === "reload" &&
                same(current, offer.from))
                offer.sourceLoad = load;
            if (offer?.stage.kind === "bound" &&
                event.reason === "new" &&
                event.previousSessionFile === offer.from.file &&
                same(current, offer.stage.to))
                offer.stage = { kind: "verified", to: offer.stage.to };
            ready = true;
        },
        shutdown(event, ctx) {
            off();
            retired = true;
            context = undefined;
            const offer = state.pending;
            if (offer?.sourceLoad !== load ||
                !same(current, offer.from) ||
                !same(identity(ctx.sessionManager), offer.from))
                return;
            if (event.reason === "reload" &&
                (offer.stage.kind === "prepared" || offer.stage.kind === "aborting"))
                offer.sourceLoad = undefined;
            if (offer.stage.kind === "prepared" && event.reason === "new")
                offer.stage = { kind: "detached", target: event.targetSessionFile };
        },
        quit() {
            for (const send of state.pending?.outbox.values() ?? [])
                send();
            state.pending = undefined;
            runtime.transfer = undefined;
        },
    };
}
//# sourceMappingURL=transfer.js.map