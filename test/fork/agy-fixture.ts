// Fake agy and herdr executables for the agy harness tests. No real agy runs:
// the fake writes an agy-shaped transcript and runs the shipped hook script
// exactly as agy's hooks.json would (sh -c <command>, payload on stdin).
import { spawn, type ChildProcess } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { shellQuote } from "../../maestro/core/shell.ts";

export const HOOK_SCRIPT = fileURLToPath(
	new URL("../../maestro/adapters/agy/stop-hook.ts", import.meta.url),
);
export const HOOK_COMMAND = `${shellQuote(process.execPath)} --experimental-strip-types --no-warnings ${shellQuote(HOOK_SCRIPT)}`;

const FAKE_AGY = `#!${process.execPath}
const { appendFileSync, mkdirSync, writeFileSync, readdirSync } = require("node:fs");
const { execSync } = require("node:child_process");
const { join } = require("node:path");
const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "models") { console.log("gemini-flash-medium\\tGemini 3.8 Flash (Medium)\\ngemini-pro\\tGemini Pro"); process.exit(0); }
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const log = process.env.FAKE_AGY_LOG;
mkdirSync(log, { recursive: true });
writeFileSync(join(log, "argv-" + readdirSync(log).length + ".json"), JSON.stringify({ args, run: process.env.MAESTRO_AGY_RUN, pane: process.env.MAESTRO_AGY_PANE }));
const conversationId = flag("--conversation") ?? "conv-" + process.pid;
const dir = join(process.env.FAKE_AGY_HOME, "brain", conversationId);
mkdirSync(dir, { recursive: true });
const transcriptPath = join(dir, "transcript.jsonl");
const hook = (payload) => {
	if (!process.env.FAKE_AGY_HOOK) return;
	execSync(process.env.FAKE_AGY_HOOK, { input: JSON.stringify({ conversationId, transcriptPath, cwd: process.cwd(), ...payload }), stdio: ["pipe", "ignore", "inherit"] });
};
if (process.env.FAKE_AGY_SESSION_START === "1") hook({ hookEventName: "SessionStart" });
const step = (type, extra) => appendFileSync(transcriptPath, JSON.stringify({ type, status: "DONE", ...extra }) + "\\n");
const prompt = flag("-i");
if (prompt !== undefined) step("USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>\\n" + prompt + "\\n</USER_REQUEST>" });
step("PLANNER_RESPONSE", { source: "MODEL", content: "", tool_calls: [{ name: "run_command" }] });
step("PLANNER_RESPONSE", { source: "MODEL", model: process.env.FAKE_AGY_MODEL ?? "fake-agy-model", content: process.env.FAKE_AGY_REPLY ?? "done" });
hook({ hookEventName: "Stop", fullyIdle: process.env.FAKE_AGY_IDLE !== "0", terminationReason: process.env.FAKE_AGY_REASON ?? "NO_TOOL_CALL", ...(process.env.FAKE_AGY_ERROR ? { error: process.env.FAKE_AGY_ERROR } : {}) });
`;

const FAKE_HERDR = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_HERDR_LOG"
`;

export interface AgyWorld {
	root: string;
	bin: string;
	log: string;
	home: string;
	herdrLog: string;
	env: NodeJS.ProcessEnv;
	processes: ChildProcess[];
	/** Run a launch command as a Herdr pane's shell would. */
	run(command: string, extra?: NodeJS.ProcessEnv): Promise<number | null>;
	launches(): { args: string[]; run?: string; pane?: string }[];
}

export function agyWorld(): AgyWorld {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro-agy-")));
	const bin = join(root, "bin");
	const log = join(root, "agy-log");
	const home = join(root, "agy-home");
	const herdrLog = join(root, "herdr.log");
	mkdirSync(bin);
	writeFileSync(join(bin, "agy"), FAKE_AGY);
	writeFileSync(join(bin, "herdr"), FAKE_HERDR);
	chmodSync(join(bin, "agy"), 0o755);
	chmodSync(join(bin, "herdr"), 0o755);
	const env: NodeJS.ProcessEnv = {
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		HOME: process.env.HOME,
		FAKE_AGY_LOG: log,
		FAKE_AGY_HOME: home,
		FAKE_AGY_HOOK: HOOK_COMMAND,
		FAKE_HERDR_LOG: herdrLog,
	};
	const processes: ChildProcess[] = [];
	return {
		root,
		bin,
		log,
		home,
		herdrLog,
		env,
		processes,
		run(command, extra = {}) {
			const child = spawn("sh", ["-c", command], {
				env: { ...env, ...extra },
				stdio: ["ignore", "ignore", "inherit"],
			});
			processes.push(child);
			return new Promise((resolve) => child.on("exit", resolve));
		},
		launches() {
			let names: string[];
			try {
				names = readdirSync(log).sort();
			} catch {
				return [];
			}
			return names.map((name) =>
				JSON.parse(readFileSync(join(log, name), "utf8")),
			);
		},
	};
}

export const report = (body: string) =>
	`Work summary.\n=== MAESTRO REPORT BEGIN ===\n${body}\n=== MAESTRO REPORT END ===`;
export const question = (body: string) =>
	`=== MAESTRO QUESTION BEGIN ===\n${body}\n=== MAESTRO QUESTION END ===`;
