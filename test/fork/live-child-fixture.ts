// A subagent's own Pi session with subagents of its own: Pi's real agent loop,
// message queue and session, the real subagents extension and child protocol, a
// scripted model, and fake child processes. Results therefore reach the model
// when Pi hands them over, one queued message per turn by default.
import "../isolated-agent-dir.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	fauxAssistantMessage,
	fauxProvider,
	fauxText,
	fauxToolCall,
	type FauxContentBlock,
	type FauxResponseStep,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "@sinclair/typebox";
import subagentDoneExtension from "../../maestro/adapters/pi/child/protocol.ts";
import type { PiRunRecord } from "../../maestro/runtime/pi-run-session-types.ts";
import { createPiExtension } from "../../pi-extension/subagents/extension.ts";
import {
	RUNTIME_KEY,
	readGlobalSlot,
	writeGlobalSlot,
	type SubagentRuntime,
} from "../../pi-extension/subagents/state.ts";
import { testHostSurface, testPresentation } from "../helpers/pi-extension.ts";
import { fixture, turn } from "./pi-run-session-fixture.ts";

/** One turn of the model: text, tool calls, or both. */
export const says = (...content: FauxContentBlock[]) =>
	fauxAssistantMessage(content, {
		stopReason: content.some((block) => block.type === "toolCall")
			? "toolUse"
			: "stop",
	});
export const text = fauxText;
export const done = () => fauxToolCall("subagent_done", {});
export const launch = (name: string) =>
	fauxToolCall("subagent", { name, task: "Look into it." });
/** Every running subagent ends while this tool runs; one named "asker" pings. */
export const endSubagents = () => fauxToolCall("end_subagents", {});

export interface LiveChild {
	/** Runs the prompt until Pi settles, with these model turns. */
	prompt(message: string, turns: FauxResponseStep[]): Promise<void>;
	/** What Escape does in Pi's terminal: empty the queue, then abort. */
	escape(): void;
	/** What the model saw, in order: `result`, `ping`, or a `subagent_done` answer. */
	seen(): string[];
	shutdowns(): number;
	exit(): { type: string; staleReport?: boolean } | undefined;
}

export const liveChild = (run: (child: LiveChild) => Promise<void>) =>
	fixture(async (f) => {
		const sessionFile = join(f.dir, "child.jsonl");
		const previousSlot = readGlobalSlot<SubagentRuntime>(RUNTIME_KEY);
		const previousFile = process.env.PI_SUBAGENT_SESSION;
		const runtime: SubagentRuntime = { runningSubagents: new Map() };
		writeGlobalSlot(RUNTIME_KEY, runtime);
		process.env.PI_SUBAGENT_SESSION = sessionFile;

		const endSubagentsTool = (pi: ExtensionAPI) =>
			pi.registerTool({
				name: "end_subagents",
				label: "End subagents",
				description: "End every running subagent.",
				parameters: Type.Object({}),
				async execute() {
					for (const row of runtime.runningSubagents.values())
						f.complete(
							// SAFETY: the run session set this row, so it is its own record.
							row as PiRunRecord,
							row.name === "asker"
								? { type: "ping", name: row.name, message: "Which one?" }
								: { type: "done" },
						);
					while (runtime.runningSubagents.size > 0) await turn();
					return { content: [{ type: "text", text: "ended" }], details: {} };
				},
			});

		const model = fauxProvider();
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
		});
		const modelRuntime = await ModelRuntime.create({
			authPath: join(f.dir, "auth.json"),
			modelsPath: null,
			allowModelNetwork: false,
		});
		modelRuntime.registerNativeProvider(model.provider);
		const resourceLoader = new DefaultResourceLoader({
			cwd: f.dir,
			agentDir: f.dir,
			settingsManager,
			noSkills: true,
			noContextFiles: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				(pi) =>
					createPiExtension({
						hostSurface: testHostSurface,
						presentation: testPresentation,
						configExamplePath: f.options.configExamplePath,
					})(pi, { infrastructure: f.options.infrastructure }),
				subagentDoneExtension,
				endSubagentsTool,
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: f.dir,
			agentDir: f.dir,
			model: model.getModel(),
			modelRuntime,
			settingsManager,
			sessionManager: SessionManager.create(f.dir, join(f.dir, "sessions")),
			resourceLoader,
		});
		let shutdowns = 0;
		await session.bindExtensions({
			shutdownHandler: () => void shutdowns++,
		});
		try {
			await run({
				async prompt(message, turns) {
					model.setResponses(turns);
					await session.prompt(message);
				},
				escape() {
					session.clearQueue();
					void session.abort();
				},
				seen: () =>
					session.sessionManager.getBranch().flatMap((entry) => {
						if (entry.type === "custom_message")
							return [entry.customType.replace("subagent_", "")];
						if (
							entry.type !== "message" ||
							entry.message.role !== "toolResult" ||
							entry.message.toolName !== "subagent_done"
						)
							return [];
						return entry.message.content.flatMap((block) =>
							block.type === "text" ? [block.text] : [],
						);
					}),
				shutdowns: () => shutdowns,
				exit: () =>
					existsSync(`${sessionFile}.exit`)
						? JSON.parse(readFileSync(`${sessionFile}.exit`, "utf8"))
						: undefined,
			});
		} finally {
			session.dispose();
			if (previousFile === undefined) delete process.env.PI_SUBAGENT_SESSION;
			else process.env.PI_SUBAGENT_SESSION = previousFile;
			writeGlobalSlot(RUNTIME_KEY, previousSlot);
		}
	});
