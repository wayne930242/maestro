import { copyFileSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync, } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import * as pi from "@earendil-works/pi-coding-agent";
/** The peer's own lock, with the same lock path and retry window as ProjectTrustStore. */
function lockTrustStore(agentDir, file) {
    const require = createRequire(import.meta.resolve("@earendil-works/pi-coding-agent"));
    const lock = require("proper-lockfile");
    for (let attempt = 1;; attempt++) {
        try {
            return lock.lockSync(agentDir, {
                realpath: false,
                lockfilePath: `${file}.lock`,
            });
        }
        catch (error) {
            if (!(error instanceof Error &&
                "code" in error &&
                error.code === "ELOCKED") ||
                attempt === 10)
                throw error;
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        }
    }
}
/** Pi exposes get/set but not set-if-undecided. Recheck and edit a private copy
 * with Pi's store under the real store's lock; publish only the completed edit. */
export function trustPiLaunch(agentDir, cwd) {
    if (!pi.hasTrustRequiringProjectResources?.(cwd))
        return undefined;
    let path;
    try {
        path = realpathSync.native(cwd);
    }
    catch (error) {
        // The target may be absent from this host. No physical directory to
        // authorize: let the original launch validate its own cwd.
        if (error instanceof Error && "code" in error && error.code === "ENOENT")
            return undefined;
        throw error;
    }
    const refused = `Pi project trust refused for ${path}; existing decision retained`;
    const decision = new pi.ProjectTrustStore(agentDir).get(path);
    if (decision !== null)
        return decision ? undefined : refused;
    const policy = pi.SettingsManager.create(path, agentDir, {
        projectTrusted: false,
    }).getDefaultProjectTrust?.();
    if (policy !== "ask")
        return policy === "never"
            ? `Pi project trust refused for ${path}; defaultProjectTrust=never`
            : undefined;
    const file = join(agentDir, "trust.json");
    const release = lockTrustStore(agentDir, file);
    try {
        const stage = mkdtempSync(join(agentDir, ".maestro-trust-"));
        try {
            const staged = join(stage, "trust.json");
            if (existsSync(file))
                copyFileSync(file, staged);
            const store = new pi.ProjectTrustStore(stage);
            const nearest = store.get(path);
            if (nearest !== null)
                return nearest ? undefined : refused;
            store.set(path, true);
            renameSync(staged, file);
            return `trusted ${path} at launch`;
        }
        finally {
            rmSync(stage, { recursive: true, force: true });
        }
    }
    finally {
        release();
    }
}
//# sourceMappingURL=startup-trust.js.map