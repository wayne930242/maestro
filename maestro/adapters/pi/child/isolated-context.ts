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

/** The hidden message @pify/memory injects at session start and after each
 * compaction: the user's own memory, which an isolated role must not see. */
const USER_MEMORY_TYPE = "memory-context";

type ContextMessage = { role: string; customType?: unknown };

function isUserMemory(message: ContextMessage): boolean {
	return message.role === "custom" && message.customType === USER_MEMORY_TYPE;
}

/** Remove in place: Pi summarizes from the arrays it passed in. */
function dropUserMemory(messages: ContextMessage[]): void {
	for (let i = messages.length - 1; i >= 0; i--)
		if (isUserMemory(messages[i])) messages.splice(i, 1);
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
	// The session keeps the entry (the extension that sent it dedupes on it);
	// only the model never receives it. An unchanged list is left to Pi.
	pi.on("context", (event) => {
		if (!event.messages.some(isUserMemory)) return;
		return { messages: event.messages.filter((m) => !isUserMemory(m)) };
	});
	// The compaction summarizer is a model call too.
	pi.on("session_before_compact", ({ preparation }) => {
		dropUserMemory(preparation.messagesToSummarize);
		dropUserMemory(preparation.turnPrefixMessages);
	});
}
