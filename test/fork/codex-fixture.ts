// A fake Codex CLI for the codex harness tests. No real Codex runs: the fake
// reads the prompt from stdin as `codex exec -` does, prints `--json` events
// on stdout, writes the `-o` last-message file and exits like codex exec.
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

const FAKE_CODEX = `#!${process.execPath}
const { mkdirSync, writeFileSync, readdirSync, readFileSync } = require("node:fs");
const { join } = require("node:path");
const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const log = process.env.FAKE_CODEX_LOG;
mkdirSync(log, { recursive: true });
const stdin = args.at(-1) === "-" ? readFileSync(0, "utf8") : undefined;
writeFileSync(join(log, "argv-" + readdirSync(log).length + ".json"), JSON.stringify({ args, stdin, cwd: process.cwd(), run: process.env.MAESTRO_CODEX_RUN }));
const resume = args[0] === "exec" && args[1] === "resume";
const thread = resume ? args.at(-2) : (process.env.FAKE_CODEX_THREAD ?? "thread-" + process.pid);
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ type: "thread.started", thread_id: thread });
emit({ type: "item.completed", item: { id: "item_0", type: "error", message: "a deprecation warning, not a failure" } });
emit({ type: "turn.started" });
const finish = () => {
	const out = flag("-o");
	if (process.env.FAKE_CODEX_ERROR) {
		emit({ type: "error", message: process.env.FAKE_CODEX_ERROR });
		emit({ type: "turn.failed", error: { message: process.env.FAKE_CODEX_ERROR } });
		if (out) writeFileSync(out, "");
		process.exit(1);
	}
	if (process.env.FAKE_CODEX_EXIT) {
		process.stderr.write("fatal: " + process.env.FAKE_CODEX_EXIT + "\\n");
		process.exit(Number(process.env.FAKE_CODEX_EXIT));
	}
	const reply = process.env.FAKE_CODEX_REPLY ?? "done";
	emit({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: reply } });
	emit({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } });
	if (out) writeFileSync(out, reply);
	process.exit(0);
};
const sleep = Number(process.env.FAKE_CODEX_SLEEP_MS ?? 0);
if (sleep > 0) setTimeout(finish, sleep); else finish();
`;

export interface CodexWorld {
	root: string;
	bin: string;
	log: string;
	env: NodeJS.ProcessEnv;
	processes: ChildProcess[];
	/** Run a launch command as a Herdr pane's shell would. */
	run(command: string, extra?: NodeJS.ProcessEnv): Promise<number | null>;
	launches(): {
		args: string[];
		stdin?: string;
		cwd: string;
		run?: string;
	}[];
}

export function codexWorld(): CodexWorld {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "maestro-codex-")));
	const bin = join(root, "bin");
	const log = join(root, "codex-log");
	mkdirSync(bin);
	writeFileSync(join(bin, "codex"), FAKE_CODEX);
	chmodSync(join(bin, "codex"), 0o755);
	const env: NodeJS.ProcessEnv = {
		PATH: `${bin}:${process.env.PATH ?? ""}`,
		HOME: process.env.HOME,
		FAKE_CODEX_LOG: log,
	};
	const processes: ChildProcess[] = [];
	return {
		root,
		bin,
		log,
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
				names = readdirSync(log).sort(
					(a, b) => Number(a.replace(/\D/g, "")) - Number(b.replace(/\D/g, "")),
				);
			} catch {
				return [];
			}
			return names.map((name) =>
				JSON.parse(readFileSync(join(log, name), "utf8")),
			);
		},
	};
}

export const question = (body: string) =>
	`=== MAESTRO QUESTION BEGIN ===\n${body}\n=== MAESTRO QUESTION END ===`;
