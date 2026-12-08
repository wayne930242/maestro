import { realpathSync } from "node:fs";
import { dirname, parse, resolve } from "node:path";
import {
	getAgentDir,
	loadProjectContextFiles,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";

function canonical(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

/** --no-context-files suppresses the default global and project load. Use
 * Pi's own discovery for the latter, including nested worktree shadowing.
 * The filesystem root already belongs first in the ancestor walk, so using
 * it for the loader's mandatory first directory adds no extra file. */
function projectContext(cwd: string) {
	const agentDir = canonical(getAgentDir());
	return loadProjectContextFiles({
		cwd,
		agentDir: parse(resolve(cwd)).root,
	}).filter(
		({ path }) =>
			canonical(dirname(path)) !== agentDir &&
			dirname(canonical(path)) !== agentDir,
	);
}

export default function isolatedContext(pi: ExtensionAPI): void {
	let cached:
		| { cwd: string; files: ReturnType<typeof projectContext> }
		| undefined;
	pi.on("before_agent_start", (event, ctx) => {
		if (cached?.cwd !== ctx.cwd)
			cached = { cwd: ctx.cwd, files: projectContext(ctx.cwd) };
		event.systemPromptOptions.contextFiles.unshift(...cached.files);
		// Extensions can contribute skills even after --no-skills discovery.
		event.systemPromptOptions.skills.length = 0;
	});
}
