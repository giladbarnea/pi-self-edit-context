// Synthetic sessions, real Pis that have them open, and the offline command, all in a temporary home.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "node:test";

const root = new URL("../..", import.meta.url).pathname;
export const pi = join(root, "node_modules/.bin/pi");
export const command = join(root, "skills/fit-context/offline.sh");

export const entriesOf = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)).slice(1);
export const rowsOf = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
export const messagesOf = (path, role) => entriesOf(path).filter((entry) => entry.message?.role === role);

export function room() {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "offline-")));
	mkdirSync(join(directory, "agent"));
	return directory;
}

export function environmentOf(directory, extra = {}) {
	return { PATH: `${join(root, "node_modules/.bin")}:${process.env.PATH}`, HOME: directory, PI_CODING_AGENT_DIR: join(directory, "agent"), TARGET_LOG: join(directory, "requests.log"), ...extra };
}

/** `selfEdit: false` is a Pi without the extension. */
export function targetArguments(directory, { session, selfEdit = true, args = [] } = {}) {
	return ["--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--offline",
		"-e", join(root, "test/fixtures/offline-target.ts"), ...(selfEdit ? ["-e", join(root, "index.ts")] : []),
		"--model", "scripted/agent", "--session-dir", directory, ...(session ? ["--session", session] : []), ...args];
}

export function turn(directory, prompt, options) {
	execFileSync(pi, ["-p", ...targetArguments(directory, options), prompt], { cwd: directory, env: environmentOf(directory), stdio: "pipe", timeout: 60_000 });
}

export const sessionIn = (directory) => join(directory, readdirSync(directory).find((name) => /^\d{4}-.*\.jsonl$/.test(name)));

/** A stopped session of three prompts, each with one read and tool changes. */
export function stoppedSession() {
	const directory = room();
	turn(directory, "WORK-1 first");
	const session = sessionIn(directory);
	for (const prompt of ["WORK-2 next", "WORK-3 next"]) turn(directory, prompt, { session });
	return { directory, session };
}

/** Folds the first prompt's work into a summary and replaces the second prompt, unless `change` says otherwise. */
export function batchFor(directory, session, change = {}) {
	const entries = entriesOf(session);
	const [first, second] = messagesOf(session, "user");
	const beforeSecond = entries.slice(0, entries.findIndex(({ id }) => id === second.id)).findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
	const batch = {
		leaf: entries.at(-1).id,
		mergeSystemMessages: true,
		operations: [{ foldRange: { from: first.id, to: beforeSecond.id, note: "the first task", summary: "SUMMARY-OF-1" } }, { id: second.id, replacement: "REPLACED-2" }],
		...change,
	};
	const path = join(mkdtempSync(join(directory, "batch-")), "batch.json");
	writeFileSync(path, JSON.stringify(batch));
	return path;
}

/** Run offline.sh; `limitBlocks` caps the size of any file it writes, as a full disk would. */
export function offline(directory, args, { limitBlocks } = {}) {
	const run = limitBlocks
		? spawnSync("bash", ["-c", 'ulimit -f "$0"; exec "$@"', String(limitBlocks), command, ...args], { cwd: directory, encoding: "utf8", env: environmentOf(directory), timeout: 120_000 })
		: spawnSync(command, args, { cwd: directory, encoding: "utf8", env: environmentOf(directory), timeout: 120_000 });
	return { code: run.status, stdout: run.stdout.trim(), stderr: run.stderr.trim() };
}

/** What the session's next request holds. */
export function nextRequest(directory, session) {
	turn(directory, "CHECK", { session });
	const { systems, messages } = JSON.parse(readFileSync(join(directory, "requests.log"), "utf8").trim().split("\n").at(-1));
	const text = JSON.stringify(messages);
	return { systems, text, fitted: text.includes("SUMMARY-OF-1") && text.includes("REPLACED-2") && !text.includes("WORK-1 first") };
}

const sleepSync = (milliseconds) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);

/** Wait without yielding, so it also works inside a synchronous call. */
export function waitUntil(what, condition, seconds = 30) {
	for (const deadline = Date.now() + seconds * 1000; !condition();) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		sleepSync(50);
	}
}

/** A failed test must not leave a process running: node --test would wait for it forever. */
const started = [];
afterEach(() => started.splice(0).forEach((child) => child.kill("SIGKILL")));
export function endAfterTest(child) {
	started.push(child);
	return child;
}

/** A Pi in RPC mode that stays running until stopped. Its output goes to files, so a synchronous test can read it. */
export function startPi(directory, options = {}, environment = {}) {
	const [outputPath, errorPath] = ["output", "errors"].map((name) => join(mkdtempSync(join(directory, "pi-")), name));
	const [output, errors] = [outputPath, errorPath].map((path) => openSync(path, "w"));
	const child = endAfterTest(spawn(pi, ["--mode", "rpc", ...targetArguments(directory, options)], { cwd: directory, env: environmentOf(directory, environment), stdio: ["pipe", output, errors] }));
	closeSync(output);
	closeSync(errors);
	const exited = new Promise((resolve) => child.on("close", resolve));
	const read = () => readFileSync(outputPath, "utf8");
	const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
	child.stdin.on("error", () => {});
	return {
		child, exited, send, output: read,
		errors: () => readFileSync(errorPath, "utf8"),
		async ready() {
			send({ type: "get_state" });
			await new Promise((resolve) => setImmediate(resolve));
			waitUntil("Pi to start", () => read().includes('"command":"get_state"'));
		},
		async prompt(message) {
			const settled = () => read().split('"type":"agent_settled"').length;
			const before = settled();
			send({ type: "prompt", message });
			await new Promise((resolve) => setImmediate(resolve));
			waitUntil("the turn to end", () => settled() > before);
		},
		async stop() {
			child.kill("SIGTERM");
			await exited;
		},
	};
}

