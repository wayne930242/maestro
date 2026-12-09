// weihung fork: agy harness. agy runs on one consumer account, so the host
// keeps its parallelism low: at most AGY_MAX_CHILDREN children machine-wide,
// whichever parent Pi launched them.
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { isFiniteNumber, isRecord, isString, } from "../../core/config/type-guards.js";
export const AGY_MAX_CHILDREN = 2;
/** A Node system error's code, read from an untyped catch. */
function errorCode(error) {
    return isString(error?.code) ? error.code : undefined;
}
function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        // EPERM: the process exists under another user.
        return errorCode(error) === "EPERM";
    }
}
function holder(file) {
    try {
        const value = JSON.parse(readFileSync(file, "utf8"));
        if (isRecord(value) && isFiniteNumber(value.pid))
            return isString(value.run)
                ? { pid: value.pid, run: value.run }
                : { pid: value.pid };
    }
    catch {
        /* unreadable: treated as held until its writer finishes */
    }
    return undefined;
}
/**
 * Take a free slot, or refuse with the runs that hold them. A slot belongs to
 * the parent process that took it; one whose parent is gone is free again.
 */
export function acquireAgySlot(directory, run, options = {}) {
    const max = options.max ?? AGY_MAX_CHILDREN;
    const pid = options.pid ?? process.pid;
    mkdirSync(directory, { recursive: true });
    const held = [];
    for (let index = 0; index < max; index++) {
        const file = join(directory, `slot-${index}.json`);
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                writeFileSync(file, JSON.stringify({ pid, run }), { flag: "wx" });
                let released = false;
                return {
                    file,
                    release() {
                        if (released)
                            return;
                        released = true;
                        // Only our own claim: a slot freed and retaken stays its new owner's.
                        if (holder(file)?.run === run)
                            rmSync(file, { force: true });
                    },
                };
            }
            catch (error) {
                if (errorCode(error) !== "EEXIST")
                    throw error;
                const owner = holder(file);
                if (owner && !alive(owner.pid)) {
                    // Move the stale claim aside, then check that what moved is the
                    // dead owner just read: another parent may have freed and retaken
                    // the slot in between. A live claim moved by mistake goes back
                    // (a hard link fails if the slot was taken again meanwhile), and
                    // the slot counts as held.
                    const stale = `${file}.stale-${pid}`;
                    try {
                        renameSync(file, stale);
                    }
                    catch {
                        continue; // another parent moved it first; try to claim it
                    }
                    const moved = holder(stale);
                    if (moved?.pid === owner.pid && moved.run === owner.run) {
                        rmSync(stale, { force: true });
                        continue;
                    }
                    try {
                        linkSync(stale, file);
                    }
                    catch {
                        // Retaken meanwhile: that claim stands, and the moved one
                        // is lost. With a third parent in this window (B moves A's
                        // claim, C takes the empty slot, B's link fails), A and C
                        // both run on one slot: one child over the cap, no leak
                        // and no double release (A's release leaves C's file).
                    }
                    rmSync(stale, { force: true });
                    held.push(moved?.run ?? file);
                    break;
                }
                held.push(owner?.run ?? file);
                break;
            }
        }
    }
    throw new Error(`agy runs at most ${max} children at a time on this machine; busy: ${held.join(", ")}. Wait for one to finish, or use a Pi model.`);
}
//# sourceMappingURL=slots.js.map