import "../isolated-agent-dir.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import {
	SessionManager,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { createPiExtension } from "../../pi-extension/subagents/extension.ts";
import {
	RUNTIME_KEY,
	writeGlobalSlot,
	type SubagentRuntime,
} from "../../pi-extension/subagents/state.ts";
import { testHostSurface, testPresentation } from "../helpers/pi-extension.ts";
import { createMockExtensionApi } from "../helpers/mock-extension-api.ts";
import { fixture, turn } from "./pi-run-session-fixture.ts";

type Fixture = Parameters<Parameters<typeof fixture>[0]>[0];
interface Reply {
	ok: boolean;
	reason?: string;
	runs?: { id: string; name: string }[];
	bind?(sm: SessionManager): void;
}

async function until(ready: () => boolean) {
	const end = Date.now() + 10_000;
	while (!ready()) {
		assert.ok(Date.now() < end, "timed out waiting for the Pi watcher");
		await turn();
	}
}

function world(f: Fixture) {
	const runtime: SubagentRuntime = {
		runningSubagents: new Map(),
		session: f.session,
	};
	writeGlobalSlot(RUNTIME_KEY, runtime);
	function load(
		parentSession?: string,
		sm = SessionManager.create(f.dir, join(f.dir, "sessions")),
	) {
		const mock = createMockExtensionApi();
		mock.api.getThinkingLevel = () => "high";
		if (parentSession) sm.newSession({ parentSession });
		const file = sm.getSessionFile()!;
		const ctx = {
			cwd: f.dir,
			sessionManager: sm,
			model: { provider: "test", id: "one" },
			modelRegistry: f.options.getLaunchSnapshot().modelRegistry,
			hasUI: false,
			ui: { notify() {}, setWidget() {} },
		};
		createPiExtension({
			hostSurface: testHostSurface,
			presentation: testPresentation,
			configExamplePath: f.options.configExamplePath,
		})(mock.api, { infrastructure: f.options.infrastructure });
		async function event(
			type: string,
			props: {
				reason: string;
				previousSessionFile?: string;
				targetSessionFile?: string;
			},
		) {
			for (const handler of mock.eventHandlers.get(type) ?? [])
				await handler({ type, ...props }, ctx);
		}
		function ask(
			op: string,
			transferId?: string,
			from = file,
			to?: string,
		): Reply {
			const q: { out?: Reply } = Object.assign(
				{ out: undefined },
				{ v: 1, mode: "rotate", op, transferId, from, to },
			);
			mock.api.events.emit("maestro:transfer", q);
			assert.ok(q.out, `no Maestro answer to ${op}`);
			if (!q.out.ok) assert.ok(q.out.reason);
			return q.out;
		}
		const execute = (
			name: string,
			params: { id?: string; name?: string; task?: string; model?: string },
			context: typeof ctx | null = ctx,
		) =>
			mock.registeredTools
				.find((tool) => tool.name === name)
				.execute("call", params, undefined, undefined, context);
		async function launch(name: string, model?: string) {
			const result = await execute("subagent", {
				name,
				task: "bounded",
				model,
			});
			const row = runtime.runningSubagents.get(result.details.id);
			assert.ok(row, JSON.stringify(result));
			return runtime.session!.getRecord(
				runtime.session!.getControlTaskId(row.id)!,
			)!;
		}
		return {
			...mock,
			ctx,
			sm,
			file,
			ask,
			execute,
			launch,
			start: (
				previousSessionFile?: string,
				reason = previousSessionFile ? "new" : "startup",
			) => event("session_start", { reason, previousSessionFile }),
			shutdown: async (reason = "new", targetSessionFile?: string) => {
				await event("session_shutdown", { reason, targetSessionFile });
				mock.invalidate();
			},
		};
	}
	return { runtime, load };
}

test("two verified rotations keep the owning process, task, controls and one terminal result", () =>
	fixture(async (f) => {
		const { runtime, load } = world(f);
		const a = load();
		await a.start();
		const child = await a.launch("worker");
		const id = child.id;
		const control = f.session.getControlTaskId(id)!;
		const handle = f.session.getHandle(control);
		const task = f.session.getTask(control)!;
		const one = randomUUID(),
			two = randomUUID();
		assert.deepEqual(
			a.ask("probe").runs?.map((r) => r.id),
			[id],
		);
		const offer = a.ask("prepare", one);
		assert.ok(offer.bind);
		await assert.rejects(a.execute("subagent_cancel", { id }), /transfer/);
		await assert.rejects(
			a.execute("subagent", { name: "copy", task: "bad" }),
			/transfer/,
		);
		await a.shutdown();
		const b = load(a.file);
		offer.bind(b.sm);
		await b.start(a.file);
		const first = (op: string) => b.ask(op, one, a.file, b.file);
		assert.equal(first("receipt").ok, false);
		assert.equal(first("activate").ok, false);
		assert.equal(first("claim").ok, true);
		assert.equal(first("claim").ok, true);
		assert.equal(first("receipt").ok, true);
		assert.equal(first("abort").ok, false);
		await assert.rejects(b.execute("subagent_interrupt", { id }), /transfer/);
		assert.equal(first("activate").ok, true);
		assert.equal(first("activate").ok, true);
		assert.equal(b.ask("prepare", one).ok, false);
		await assert.rejects(
			a.execute("subagent_cancel", { id }, null),
			/transfer/,
		);
		await assert.rejects(
			b.execute("subagent_cancel", { id }, a.ctx),
			/transfer/,
		);
		await b.execute("subagent_interrupt", { id });
		assert.equal(child.lifecycle.turn.kind, "interrupted");
		const next = b.ask("prepare", two);
		assert.ok(next.bind);
		await b.shutdown();
		const c = load(b.file);
		next.bind(c.sm);
		await c.start(b.file);
		assert.equal(c.ask("claim", one, a.file, b.file).ok, false);
		assert.equal(c.ask("claim", two, b.file, c.file).ok, true);
		assert.equal(c.ask("activate", two, b.file, c.file).ok, true);
		assert.equal(runtime.runningSubagents.get(id), child);
		assert.equal(runtime.session!.getHandle(control), handle);
		assert.equal(runtime.session!.getTask(control), task);
		assert.equal(task.session?.parentSessionId, a.sm.getSessionId());
		assert.equal(f.registrations(), 1);
		assert.equal(f.commands.length, 1);
		await assert.rejects(
			b.execute("subagent_cancel", { id }, null),
			/transfer/,
		);
		await c.execute("subagent_cancel", { id });
		await until(() => c.sentMessages.length > 0);
		assert.equal(c.sentMessages.length, 1);
		assert.equal(c.sentMessages[0].message.details.id, id);
		assert.equal(c.sentMessages[0].message.details.error, "cancelled");
		assert.equal(a.sentMessages.length + b.sentMessages.length, 0);
		await c.shutdown("quit");
	}));

test("hold results, a question and a fallback across teardown and claim; retry only a rejected send", () =>
	fixture(async (f) => {
		const { runtime, load } = world(f);
		const a = load();
		await a.start();
		const early = await a.launch("done"),
			late = await a.launch("help");
		const retry = await a.launch("retry", "test/one, test/two");
		const id = randomUUID();
		const offer = a.ask("prepare", id);
		assert.ok(offer.bind);
		f.complete(early);
		await until(() => !!f.session.getCompleted(early.id));
		await a.shutdown();
		f.complete(late, { type: "ping", name: late.name, message: "which?" });
		await until(() => !!f.session.getCompleted(late.id));
		const b = load(a.file);
		offer.bind(b.sm);
		await b.start(a.file);
		const accept = (op: string) => b.ask(op, id, a.file, b.file);
		assert.equal(accept("claim").ok, true);
		f.complete(retry, { type: "error", errorMessage: "busy" });
		await until(() => !!f.session.getCompleted(retry.id));
		await turn();
		assert.equal(a.sentMessages.length + b.sentMessages.length, 0);
		assert.equal(f.commands.length, 3);
		assert.equal(runtime.runningSubagents.size, 3);
		const send = b.api.sendMessage;
		b.api.sendMessage = (
			m: { customType: string },
			options: Parameters<ExtensionAPI["sendMessage"]>[1],
		) => {
			if (m.customType === "subagent_ping") throw new Error("not recorded");
			send(m, options);
		};
		assert.equal(accept("activate").ok, false);
		assert.equal(late.lifecycle.delivery, "pending");
		assert.equal(b.sentMessages.length, 1);
		b.api.sendMessage = send;
		assert.equal(accept("receipt").ok, true);
		assert.equal(accept("activate").ok, true);
		assert.equal(accept("activate").ok, true);
		await until(() => runtime.runningSubagents.get(retry.id) !== retry);
		const fallback = runtime.session!.getRecord(retry.id)!;
		assert.equal(fallback.runtimePlan?.model, "test/two");
		assert.equal(f.commands.length, 4);
		assert.equal(
			f.session.getTask(retry.id)?.session?.parentSessionId,
			a.sm.getSessionId(),
		);
		f.complete(fallback);
		await until(() => runtime.runningSubagents.size === 0);
		assert.deepEqual(
			b.sentMessages
				.filter((m) => m.message.customType !== "subagent_status")
				.map((m) => m.message.details.id),
			[early.id, late.id, retry.id],
		);
		assert.equal(b.sentMessages[1].message.details.message, "which?");
		assert.equal(b.sentMessages.at(-1).message.details.attempts.length, 2);
		assert.equal(a.sentMessages.length, 0);
		await b.shutdown("quit");
	}));

test("known refusal resumes only the live source; stale attempts and untracked rows cannot authorize a transfer", () =>
	fixture(async (f) => {
		const { runtime, load } = world(f);
		const a = load();
		await a.start();
		const child = await a.launch("worker");
		const id = randomUUID();
		assert.equal(a.ask("prepare", "invalid").ok, false);
		assert.equal(a.ask("prepare", id, a.file + "wrong").ok, false);
		runtime.runningSubagents.set("legacy", { ...child, id: "legacy" });
		assert.equal(a.ask("probe").ok, false);
		runtime.runningSubagents.delete("legacy");
		const offer = a.ask("prepare", id);
		assert.ok(offer.bind);
		assert.equal(a.ask("abort", randomUUID()).ok, false);
		f.complete(child);
		await until(() => !!f.session.getCompleted(child.id));
		await turn();
		assert.equal(a.sentMessages.length, 0);
		assert.equal(a.ask("abort", id).ok, true);
		assert.equal(a.ask("abort", id).ok, true);
		assert.equal(a.ask("prepare", id).ok, false);
		assert.throws(() => offer.bind!(a.sm));
		assert.equal(a.sentMessages.length, 1);
		await a.shutdown("quit");
	}));

test("recheck the owner's inventory, recover a partial claim on reload and reject an unrelated switch", () =>
	fixture(async (f) => {
		const { runtime, load } = world(f);
		const a = load();
		await a.start();
		const child = await a.launch("worker");
		const id = randomUUID();
		const offer = a.ask("prepare", id);
		assert.ok(offer.bind);
		const destination = SessionManager.create(f.dir, join(f.dir, "sessions"));
		await a.shutdown("new", destination.getSessionFile());
		const abandoned = {
			v: 1,
			mode: "rotate",
			op: "abort",
			from: a.file,
			transferId: id,
		};
		a.api.events.emit("maestro:transfer", abandoned);
		assert.equal(Object.hasOwn(abandoned, "out"), false);
		const b = load(undefined, destination);
		offer.bind(b.sm);
		await b.start(a.file);
		runtime.runningSubagents.delete(child.id);
		assert.equal(b.ask("claim", id, a.file, b.file).ok, false);
		runtime.runningSubagents.set(child.id, child);
		assert.equal(b.ask("claim", id, a.file, b.file).ok, true);
		await b.shutdown("reload");
		const recovered = load(undefined, b.sm);
		await recovered.start(undefined, "reload");
		assert.equal(recovered.ask("receipt", id, a.file, b.file).ok, true);
		assert.equal(recovered.ask("activate", id, a.file, b.file).ok, true);
		await recovered.shutdown();
		const unrelated = load(b.file);
		await unrelated.start(b.file);
		assert.equal(unrelated.ask("prepare", randomUUID()).ok, false);
		await assert.rejects(
			unrelated.execute("subagent_cancel", { id: child.id }),
			/transfer/,
		);
		f.complete(child);
		await until(() => !!f.session.getCompleted(child.id));
		await turn();
		assert.equal(unrelated.sentMessages.length, 0);
		await unrelated.shutdown("resume");
		const returned = load(undefined, b.sm);
		await returned.start(unrelated.file, "resume");
		await until(() => returned.sentMessages.length === 1);
		assert.equal(returned.sentMessages[0].message.details.id, child.id);
		await returned.shutdown("quit");
	}));

test("cancel a waiting fallback immediately after activation without launching another attempt", () =>
	fixture(async (f) => {
		const { runtime, load } = world(f);
		const a = load();
		await a.start();
		const child = await a.launch("worker", "test/one, test/two");
		const id = randomUUID();
		const offer = a.ask("prepare", id);
		assert.ok(offer.bind);
		await a.shutdown();
		f.complete(child, { type: "error", errorMessage: "busy" });
		await until(() => !!runtime.heldDeliveries?.length);
		const b = load(a.file);
		offer.bind(b.sm);
		await b.start(a.file);
		assert.equal(b.ask("claim", id, a.file, b.file).ok, true);
		assert.equal(b.ask("activate", id, a.file, b.file).ok, true);
		await b.execute("subagent_cancel", { id: child.id });
		await until(() => b.sentMessages.length === 1);
		assert.equal(f.commands.length, 1);
		assert.equal(b.sentMessages[0].message.details.error, "cancelled");
		await b.shutdown("quit");
	}));

test("a reload of the exact source can abort its unclaimed offer and release the queued result once", () =>
	fixture(async (f) => {
		const { load } = world(f);
		const a = load();
		await a.start();
		const child = await a.launch("worker");
		const id = randomUUID();
		assert.equal(a.ask("prepare", id).ok, true);
		await a.shutdown("reload");
		f.complete(child);
		await until(() => !!f.session.getCompleted(child.id));
		const reloaded = load(undefined, a.sm);
		await reloaded.start(undefined, "reload");
		assert.equal(reloaded.sentMessages.length, 0);
		assert.equal(reloaded.ask("abort", id).ok, true);
		assert.equal(reloaded.ask("abort", id).ok, true);
		assert.equal(reloaded.sentMessages.length, 1);
		assert.equal(reloaded.sentMessages[0].message.details.id, child.id);
		await reloaded.shutdown("quit");
	}));

for (const reason of ["new", "resume", "fork"]) {
	test(`a plain ${reason} cannot acquire a successor's later launch or its fallback`, () =>
		fixture(async (f) => {
			const { runtime, load } = world(f);
			const a = load();
			await a.start();
			const id = randomUUID();
			const offer = a.ask("prepare", id);
			assert.ok(offer.bind);
			await a.shutdown();
			const b = load(a.file);
			offer.bind(b.sm);
			await b.start(a.file);
			assert.equal(b.ask("claim", id, a.file, b.file).ok, true);
			assert.equal(b.ask("activate", id, a.file, b.file).ok, true);
			const child = await b.launch("later", "test/one, test/two");
			const ends = await b.launch("finished");
			await b.shutdown(reason);
			const c = load(b.file);
			await c.start(b.file, reason);
			await assert.rejects(
				c.execute("subagent_interrupt", { id: child.id }),
				/transfer/,
			);
			await assert.rejects(
				c.execute("subagent_cancel", { id: child.id }, null),
				/transfer/,
			);
			await assert.rejects(
				b.execute("subagent_cancel", { id: child.id }, null),
				/transfer/,
			);
			f.complete(ends);
			f.complete(child, { type: "error", errorMessage: "busy" });
			await until(() => runtime.heldDeliveries?.length === 2);
			assert.equal(c.sentMessages.length, 0);
			assert.equal(f.commands.length, 2);
			await c.shutdown("resume");
			const returned = load(undefined, b.sm);
			await returned.start(c.file, "resume");
			await until(() => runtime.runningSubagents.get(child.id) !== child);
			assert.equal(f.commands.length, 3);
			const fallback = runtime.session!.getRecord(child.id)!;
			f.complete(fallback);
			await until(() => runtime.runningSubagents.size === 0);
			assert.deepEqual(
				returned.sentMessages
					.filter((m) => m.message.customType === "subagent_result")
					.map((m) => m.message.details.id),
				[ends.id, child.id],
			);
			assert.equal(c.sentMessages.length, 0);
			await returned.shutdown("quit");
		}));
}

for (const bad of ["previous", "file", "id", "resume", "no binder"]) {
	test(`refuse a replacement with wrong ${bad} without releasing the run`, () =>
		fixture(async (f) => {
			const { load } = world(f);
			const a = load();
			await a.start();
			const child = await a.launch("worker");
			const id = randomUUID();
			const offer = a.ask("prepare", id);
			assert.ok(offer.bind);
			await a.shutdown();
			const b = load(a.file);
			if (bad !== "no binder") offer.bind(b.sm);
			if (bad === "file") b.sm.getSessionFile = () => b.file + "-other";
			if (bad === "id") b.sm.getSessionId = () => "different";
			await b.start(
				bad === "previous" ? "wrong" : a.file,
				bad === "resume" ? "resume" : "new",
			);
			assert.equal(b.ask("claim", id, a.file, b.file).ok, false);
			assert.equal(b.ask("abort", id, a.file).ok, false);
			await assert.rejects(
				b.execute("subagent_cancel", { id: child.id }),
				/transfer/,
			);
			f.complete(child);
			await until(() => !!f.session.getCompleted(child.id));
			await turn();
			assert.equal(a.sentMessages.length + b.sentMessages.length, 0);
			assert.equal(child.lifecycle.delivery, "pending");
			await b.shutdown("quit");
		}));
}
