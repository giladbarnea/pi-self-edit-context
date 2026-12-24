// offline.sh fits a stopped session: the session's next request has the new window, and a refused batch leaves the file as it was.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { apply, holdersOf } from "../offline.ts";
import { rejectionsPerRequest } from "./fixtures/anthropic-request.mjs";
import { batchFor, command, endAfterTest, entriesOf, environmentOf, messagesOf, nextRequest, offline, rowsOf, startPi, stoppedSession, turn, waitUntil } from "./fixtures/offline-session.mjs";

/** Run apply and require that it refuses for this reason and leaves the session byte for byte as it was. */
function assertRefused(directory, session, batch, reason) {
	const before = readFileSync(session);
	const run = offline(directory, ["apply", session, batch]);
	assert.match(run.stderr, reason);
	assert.equal(run.code, 1);
	assert(readFileSync(session).equals(before), "a refused batch changed the session");
}

/** A PATH with an lsof that runs this script; no script means no lsof. */
function pathWithLsof(script) {
	const bin = mkdtempSync(join(tmpdir(), "offline-bin-"));
	if (script) writeFileSync(join(bin, "lsof"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return bin;
}

/** Replace functions of node:fs, or other properties, while `run` runs. Each replacement gets the original. */
function replacing(replacements, run, target = fs) {
	const originals = Object.entries(replacements).map(([name]) => [name, target[name]]);
	for (const [name, original] of originals) target[name] = replacements[name](original);
	syncBuiltinESMExports();
	try { return run(); } finally {
		for (const [name, original] of originals) target[name] = original;
		syncBuiltinESMExports();
	}
}

const windowOf = (path) => JSON.stringify(SessionManager.open(path).buildSessionProjection().messages);

/** Apply without the command and its wait for a late Pi. */
function applyNow(session, batch, options = {}) {
	apply(session, batch, { waitSeconds: 0, say: () => {}, ...options });
}

/** Run the command that apply printed to undo the edit. */
const undo = (said) => execFileSync("sh", ["-c", said.match(/^truncate -s \d+ .*$/m)[0]]);
const jsonLines = (text) => text.split("\n").map((line) => JSON.parse(line));

test("a stopped session wakes up in the checked window, with one system message and every original kept", async () => {
	const { directory, session } = stoppedSession();
	const before = readFileSync(session);
	const batch = batchFor(directory, session);

	const read = offline(directory, ["read", session]);
	assert.equal(read.code, 0, read.stderr);
	assert(read.stderr.endsWith(`Leaf: ${entriesOf(session).at(-1).id}`), read.stderr);
	assert.deepEqual([...new Set(jsonLines(read.stdout).map(({ state }) => state))], ["visible"]);

	const check = offline(directory, ["check", session, batch]);
	assert.equal(check.code, 0, check.stderr);
	assert(readFileSync(session).equals(before), "read or check changed the session");
	assert.match(check.stderr, /^Accepted, nothing written to the session\./);
	const replaced = jsonLines(check.stdout).filter(({ state }) => state === "replaced");
	assert.deepEqual(replaced.map(({ content, original }) => [content[0].text, original[0].text]), [["SUMMARY-OF-1", "WORK-1 first"], ["REPLACED-2", "WORK-2 next"]]);

	const applied = offline(directory, ["apply", session, batch]);
	assert.equal(applied.code, 0, applied.stderr);
	assert.match(applied.stdout, /^Adding \d+ records to .*\nTo undo this, .*\ntruncate -s \d+ .*\nDon't start the session until this says "Done", in about 10 seconds\.\nDone\./);
	assert(readFileSync(session).subarray(0, before.length).equals(before), "apply changed earlier bytes");
	assert.deepEqual(readdirSync(dirname(batch)), ["batch.json"], "apply left another file");
	const firstNewEntry = entriesOf(session).length;
	const { fitted, systems, text } = nextRequest(directory, session);
	assert(fitted, `the next request should have the new window: ${text}`);
	assert(text.includes("WORK-3 next"), "the newest turn is gone");
	assert.equal(systems, 1);
	assert.deepEqual(await rejectionsPerRequest(rowsOf(session), firstNewEntry), []);

	const after = offline(directory, ["read", session]).stdout;
	const states = new Map(jsonLines(after).map(({ id, state }) => [id, state]));
	assert.equal(states.get(messagesOf(session, "assistant")[0].id), "removed");
	assert.equal(states.get(messagesOf(session, "user")[0].id), "replaced");
});

test("merging the system messages keeps an earlier compaction's summary and what it left out", () => {
	const { directory, session } = stoppedSession();
	const manager = SessionManager.open(session, directory);
	manager.appendCompaction("REAL-SUMMARY", messagesOf(session, "user")[1].id, 1000);
	turn(directory, "WORK-4 after the compaction", { session });
	applyNow(session, batchFor(directory, session, { operations: undefined }));
	const { systems, text } = nextRequest(directory, session);
	assert.equal(systems, 1);
	assert(text.includes("REAL-SUMMARY") && text.includes("WORK-2 next") && text.includes("WORK-4 after"), text);
	assert(!text.includes("WORK-1 first"), "the merge brought back what the compaction left out");
});

test("a batch that would break the window is refused, naming what is at fault", () => {
	const { directory, session } = stoppedSession();
	const [users, assistants, results] = ["user", "assistant", "toolResult"].map((role) => messagesOf(session, role));
	const refusals = [
		[{ operations: [{ id: assistants[0].id, replacement: null }] }, new RegExp(`result ${results[0].id} would lose its call`)],
		[{ operations: [{ id: results[0].id, replacement: null }] }, new RegExp(`call ${assistants[0].id}\\.c0 would lose its result`)],
		[{ mergeSystemMessages: false, operations: [{ id: users[0].id, replacement: null }] }, new RegExp(`the context would start with ${assistants[0].id}`)],
		[{ mergeSystemMessages: false, operations: [{ foldRange: { from: assistants[1].id, to: results[1].id, note: "x", summary: "SUM" } }] }, /would directly follow assistant message .* which Anthropic rejects/],
		[{ operations: [{ id: "deadbeef", replacement: null }] }, /deadbeef is not an editable entry/],
		[{ operations: [{ id: users[1].id, replacement: null }, { id: users[1].id, replacement: "x" }] }, /was removed by operation 1 of this batch/],
		[{ operations: [{ ID: users[1].id, replacement: null }] }, /Operation 1: invalid operation shape/],
		[{ mergeSystemMessages: false, operations: [] }, /Nothing to apply/],
		[{ leaf: "deadbeef" }, /entry deadbeef, which is not on this session's active branch/],
		[{ mergeSystemMessage: true }, /is not a batch: expected/],
	];
	for (const [change, reason] of refusals) assertRefused(directory, session, batchFor(directory, session, change), reason);
});

test("turns newer than the batch are kept, and a window edited after it is refused", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	turn(directory, "WORK-4 newer", { session });
	applyNow(session, batch);
	const { fitted, text } = nextRequest(directory, session);
	assert(fitted && text.includes("ANSWER to WORK-4 newer"), text);
	assertRefused(directory, session, batch, /The window was edited after the batch was made/);
});

test("after a write that fails, is cut short or can't be checked, the printed command brings the session back", () => {
	const fails = (code) => () => () => { throw new Error(`${code}: made to fail`); };
	const half = (original) => (file, bytes) => original(file, bytes, 0, Math.floor(bytes.length / 2));
	const blank = (original) => (file, bytes) => original(file, `${" ".repeat(bytes.length - 1)}\n`);
	let looks = 0;
	const faults = {
		"ENOSPC: made to fail": [{ writeSync: fails("ENOSPC") }],
		"the disk took only part of it": [{ writeSync: half }],
		"the window is not the one that was checked": [{ writeSync: blank }],
		"EIO: made to fail": [{ fsyncSync: fails("EIO") }],
		"lsof failed": [{}, { holders: () => { if (++looks === 2) throw new Error("lsof failed"); return []; } }],
	};
	for (const [reason, [fault, options]] of Object.entries(faults)) {
		const { directory, session } = stoppedSession();
		const batch = batchFor(directory, session);
		const before = readFileSync(session);
		let said;
		assert.throws(() => replacing(fault, () => applyNow(session, batch, { say: (text) => (said = text), ...options })), {
			message: `The edit is not in place as planned: ${reason}. Stop any Pi that has the session. If the session has newer turns, don't undo the edit, apply the batch again. Otherwise undo it with the truncate command above`,
		});
		undo(said);
		assert(readFileSync(session).equals(before), reason);
		applyNow(session, batch);
	}
});

test("a turn that lands just before the write is not passed over in silence", () => {
	const { directory, session } = stoppedSession();
	const afterTurn = (original) => (...args) => {
		turn(directory, "WORK-4 meanwhile", { session, selfEdit: false });
		return original(...args);
	};
	assert.throws(() => replacing({ writeSync: afterTurn }, () => applyNow(session, batchFor(directory, session))), /not in place as planned: something else wrote to the session at the same moment\. Stop any Pi that has the session\. Don't undo the edit/);
	assert(readFileSync(session, "utf8").includes("ANSWER to WORK-4 meanwhile"));
});

test("the printed command undoes a finished edit exactly, in a folder with a quote in its name", () => {
	const { directory, session: original } = stoppedSession();
	const session = join(directory, "it's here", basename(original));
	mkdirSync(dirname(session));
	renameSync(original, session);
	const before = readFileSync(session);
	const said = [];
	applyNow(session, batchFor(directory, session), { say: (text) => said.push(text) });
	assert(!readFileSync(session).equals(before));
	undo(said.join("\n"));
	assert(readFileSync(session).equals(before));
});

test("a history larger than a pipe holds reaches a slow reader whole", () => {
	const { directory, session } = stoppedSession();
	applyNow(session, batchFor(directory, session, { operations: [{ id: messagesOf(session, "user")[1].id, replacement: "x".repeat(300_000) }] }));
	const run = spawnSync("sh", ["-c", '"$0" read "$1" | (sleep 2; cat)', command, session], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert(run.stdout.includes("x".repeat(300_000)), run.stderr);
	assert(run.stdout.includes("ANSWER to WORK-3 next"), run.stderr);
});

test("a session file that disappears just before the write is not created anew", () => {
	const { directory, session } = stoppedSession();
	assert.throws(() => applyNow(session, batchFor(directory, session), { holders: () => { rmSync(session); return []; } }), /ENOENT/);
	assert(!existsSync(session));
});

test("an lsof that is missing, fails or is killed is not taken for \"nobody\"", () => {
	const { session } = stoppedSession();
	const answer = (script) => replacing({ PATH: () => pathWithLsof(script) }, () => holdersOf(session), process.env);
	assert.deepEqual(answer("exit 1"), []);
	assert.deepEqual(answer("printf 'p12\\ncpi\\nf5\\n'"), [{ pid: 12, name: "pi" }]);
	for (const script of [undefined, "echo 'lsof: no access' >&2; exit 1", "kill -9 $$", "exit 0"]) assert.throws(() => answer(script), /lsof could not check who has/, String(script));
});

test("a closed output stops apply before it writes", () => {
	const { directory, session } = stoppedSession();
	const before = readFileSync(session);
	const run = spawnSync("sh", ["-c", '"$0" apply "$1" "$2" | true', command, session, batchFor(directory, session)], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert.match(run.stderr, /EPIPE/);
	assert(readFileSync(session).equals(before));
});

test("a last line cut short is refused, not repaired; an earlier one is skipped, as Pi does", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	appendFileSync(session, '{"type":"message","id":"aaaa');
	assertRefused(directory, session, batch, /ends in the middle of a line/);
	const read = offline(directory, ["read", session]);
	assert.equal(read.stdout, "");
	assert.match(read.stderr, /ends in the middle of a line/);
	appendFileSync(session, "\nnull\n");
	applyNow(session, batch);
});

test("a session stopped in the middle of a call is refused until the batch removes that call", async () => {
	const { directory, session } = stoppedSession();
	const target = startPi(directory, { session, selfEdit: false });
	await target.ready();
	target.send({ type: "prompt", message: "HANG" });
	await new Promise((resolve) => setImmediate(resolve));
	const hanging = () => messagesOf(session, "assistant").find(({ message }) => message.content.some(({ name }) => name === "hang"));
	waitUntil("the call", () => readFileSync(session, "utf8").endsWith("\n") && hanging() !== undefined);
	target.child.kill("SIGKILL");
	await target.exited;
	const batch = batchFor(directory, session);
	assertRefused(directory, session, batch, new RegExp(`call ${hanging().id}\\.c0 would lose its result`));
	const { operations } = JSON.parse(readFileSync(batch, "utf8"));
	applyNow(session, batchFor(directory, session, { operations: [...operations, { id: hanging().id, replacement: null }] }));
});

test("a session is found by the start of its ID, and an ambiguous, unknown or outdated one is refused", () => {
	const { directory, session } = stoppedSession();
	const folder = join(directory, "agent", "sessions", "--project--");
	mkdirSync(folder, { recursive: true });
	const id = rowsOf(session)[0].id;
	const stored = join(folder, basename(session));
	renameSync(session, stored);
	const run = (reference) => offline(directory, ["read", reference]);
	assert.match(run(id.slice(0, 13)).stderr, new RegExp(`The history of ${id}`));
	assert.match(run("ffffffff").stderr, /no session in .* whose ID starts with it/);
	writeFileSync(join(folder, `2026-01-01T00-00-00-000Z_${id.slice(0, 13)}-other.jsonl`), "");
	assert.match(run(id.slice(0, 13)).stderr, /2 sessions have an ID that starts with/);
	const old = join(directory, "old.jsonl");
	writeFileSync(old, `${JSON.stringify({ type: "session", version: 2, id: "old", cwd: directory })}\n`);
	assert.match(run(old).stderr, /old\.jsonl is not a version 3 Pi session/);
	const doubled = join(directory, "doubled.jsonl");
	writeFileSync(doubled, `${readFileSync(stored, "utf8")}${JSON.stringify(rowsOf(stored)[0])}\n`);
	assert.match(run(doubled).stderr, /has more than one session header/);
});

test("a session any other process has open is refused, naming the process", async () => {
	const { directory, session } = stoppedSession();
	const tail = endAfterTest(spawn("tail", ["-f", session], { stdio: "ignore" }));
	waitUntil("tail to open the session", () => holdersOf(session).length > 0);
	assertRefused(directory, session, batchFor(directory, session), new RegExp(`Nothing written: process ${tail.pid} \\(tail\\) has this session open`));
	tail.kill();
	await new Promise((resolve) => tail.on("close", resolve));
});

test("a Pi without Self Edit that takes a turn while the batch is being checked: nothing is written", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const holders = (path) => {
		turn(directory, "WORK-4 meanwhile", { session, selfEdit: false });
		return holdersOf(path);
	};
	const said = [];
	assert.throws(() => applyNow(session, batch, { holders, say: (text) => said.push(text) }), /Nothing written: the session changed while the batch was being checked/);
	assert.deepEqual(said, [], "a refusal must not show the command that would cut off the turn");
	assert(!entriesOf(session).some(({ type }) => type === "context_edit"));
});

test("the packed package runs the command with nothing but pi on the path", () => {
	const { directory, session } = stoppedSession();
	const packed = mkdtempSync(join(directory, "packed-"));
	const root = new URL("..", import.meta.url).pathname;
	const [{ filename }] = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", packed], { cwd: root, encoding: "utf8" }));
	execFileSync("tar", ["-xzf", join(packed, filename), "-C", packed]);
	const script = join(packed, "package/skills/fit-context/offline.sh");
	assert(statSync(script).mode & 0o100, "offline.sh should be executable");
	const run = spawnSync(script, ["read", session], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert.equal(run.status, 0, run.stderr);
	assert(run.stdout.includes("ANSWER to WORK-3 next"));
	const usage = spawnSync(script, ["--help"], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert.match(usage.stderr, /^Usage:\n {2}offline\.sh read/);
});
