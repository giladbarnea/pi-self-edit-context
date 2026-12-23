// offline.sh fits a stopped session: the session's next request has the new window, and a refused batch leaves the file as it was.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs, { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { apply, holdersOf } from "../offline.ts";
import { rejectionsPerRequest } from "./fixtures/anthropic-request.mjs";
import { batchFor, command, endAfterTest, entriesOf, environmentOf, messagesOf, nextRequest, offline, pi, room, rowsOf, sessionIn, startPi, stoppedSession, targetArguments, turn, waitUntil } from "./fixtures/offline-session.mjs";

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

/** Apply without the command and its wait for a late Pi; give the path of the copy it names. */
function applyNow(session, batch, options = {}) {
	let copy;
	apply(session, batch, { waitSeconds: 0, say: (text) => (copy = copyIn(text)), ...options });
	return copy;
}

const copyIn = (text) => text.match(/The session as it was is in (.*)\. If this is interrupted/)[1];

test("a stopped session wakes up in the checked window, with one system message and every original kept", async () => {
	const { directory, session } = stoppedSession();
	const before = readFileSync(session);
	const batch = batchFor(directory, session);
	const [history, window] = [join(directory, "history.jsonl"), join(directory, "window.jsonl")];

	const read = offline(directory, ["read", session, history]);
	assert.equal(read.code, 0, read.stderr);
	assert(read.stdout.endsWith(`Leaf: ${entriesOf(session).at(-1).id}`), read.stdout);
	assert.deepEqual([...new Set(rowsOf(history).map(({ state }) => state))], ["visible"]);

	const check = offline(directory, ["check", session, batch, window]);
	assert.equal(check.code, 0, check.stderr);
	assert(readFileSync(session).equals(before), "read or check changed the session");
	const replaced = rowsOf(window).filter(({ state }) => state === "replaced");
	assert.deepEqual(replaced.map(({ content, original }) => [content[0].text, original[0].text]), [["SUMMARY-OF-1", "WORK-1 first"], ["REPLACED-2", "WORK-2 next"]]);

	const applied = offline(directory, ["apply", session, batch]);
	assert.equal(applied.code, 0, applied.stderr);
	assert.match(applied.stdout, /^Adding \d+ records to .*\nThe session as it was is in .*\nDon't start the session until this says "Done", in about 10 seconds\.\nDone\./);
	assert(readFileSync(session).subarray(0, before.length).equals(before), "apply changed earlier bytes");
	const copy = copyIn(applied.stdout);
	assert(readFileSync(copy).equals(before), "the copy is not the session as it was");
	assert.equal(statSync(copy).mode & 0o777, 0o600);
	assert.equal(dirname(copy), dirname(batch));
	const firstNewEntry = entriesOf(session).length;
	const { fitted, systems, text } = nextRequest(directory, session);
	assert(fitted, `the next request should have the new window: ${text}`);
	assert(text.includes("WORK-3 next"), "the newest turn is gone");
	assert.equal(systems, 1);
	assert.deepEqual(await rejectionsPerRequest(rowsOf(session), firstNewEntry), []);

	const after = join(directory, "after.jsonl");
	offline(directory, ["read", session, after]);
	const states = new Map(rowsOf(after).map(({ id, state }) => [id, state]));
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

test("after a write that fails, is cut short or can't be checked, apply names the copy, which brings the session back", () => {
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
		let message;
		try { replacing(fault, () => applyNow(session, batch, options)); } catch (error) { message = error.message; }
		const copy = message?.match(/^The edit is not in place as planned: (.*)\. Stop any Pi that has the session, then copy (.*) over the session file\. If the session has newer turns, keep them: don't copy, apply the batch again$/);
		assert.equal(copy?.[1], reason, message);
		copyFileSync(copy[2], session);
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
	assert.throws(() => replacing({ writeSync: afterTurn }, () => applyNow(session, batchFor(directory, session))), /not in place as planned: something else wrote to the session at the same moment/);
	assert(readFileSync(session, "utf8").includes("ANSWER to WORK-4 meanwhile"));
});

test("without a copy, nothing is written; the caller can say where it goes", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const before = readFileSync(session);
	const copy = join(directory, "it's my copy");
	writeFileSync(copy, "another file");
	const refused = offline(directory, ["apply", session, batch, copy]);
	assert.match(refused.stderr, /EEXIST/);
	assert(readFileSync(session).equals(before));
	assert.equal(readFileSync(copy, "utf8"), "another file");
	assert.throws(() => applyNow(session, batch, { copyPath: join(directory, "no-folder", "copy") }), /ENOENT/);
	assert(readFileSync(session).equals(before));
	rmSync(copy);
	const run = offline(directory, ["apply", session, batch, "it's my copy"]);
	assert.equal(run.code, 0, run.stderr);
	assert.equal(copyIn(run.stdout), copy);
	assert(readFileSync(copy).equals(before));
});

test("a session file that disappears just before the write is not created anew", () => {
	const { directory, session } = stoppedSession();
	assert.throws(() => applyNow(session, batchFor(directory, session), { say: () => rmSync(session, { force: true }) }), /ENOENT/);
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
	const read = offline(directory, ["read", session, join(directory, "history.jsonl")]);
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

test("a batch can be rehearsed on a fork, which has another session ID", () => {
	const { directory, session } = stoppedSession();
	const before = readFileSync(session);
	const batch = batchFor(directory, session);
	const rehearsal = room();
	execFileSync(pi, ["-p", ...targetArguments(rehearsal, { selfEdit: false, args: ["--fork", session] }), "CHECK"], { cwd: rehearsal, env: environmentOf(rehearsal), stdio: "pipe" });
	const fork = sessionIn(rehearsal);
	assert.notEqual(rowsOf(fork)[0].id, rowsOf(session)[0].id);
	applyNow(fork, batch);
	assert(nextRequest(rehearsal, fork).fitted);
	assert(readFileSync(session).equals(before));
});

test("a session is found by the start of its ID, and an ambiguous, unknown or outdated one is refused", () => {
	const { directory, session } = stoppedSession();
	const folder = join(directory, "agent", "sessions", "--project--");
	mkdirSync(folder, { recursive: true });
	const id = rowsOf(session)[0].id;
	const stored = join(folder, basename(session));
	renameSync(session, stored);
	const run = (reference, output) => offline(directory, ["read", reference, join(directory, output)]);
	assert.match(run(id.slice(0, 13), "one.jsonl").stdout, new RegExp(`the history of ${id}`));
	assert.match(run("ffffffff", "none.jsonl").stderr, /no session in .* whose ID starts with it/);
	writeFileSync(join(folder, `2026-01-01T00-00-00-000Z_${id.slice(0, 13)}-other.jsonl`), "");
	assert.match(run(id.slice(0, 13), "two.jsonl").stderr, /2 sessions have an ID that starts with/);
	const old = join(directory, "old.jsonl");
	writeFileSync(old, `${JSON.stringify({ type: "session", version: 2, id: "old", cwd: directory })}\n`);
	assert.match(run(old, "old-history.jsonl").stderr, /old\.jsonl is not a version 3 Pi session/);
	const doubled = join(directory, "doubled.jsonl");
	writeFileSync(doubled, `${readFileSync(stored, "utf8")}${JSON.stringify(rowsOf(stored)[0])}\n`);
	assert.match(run(doubled, "doubled-history.jsonl").stderr, /has more than one session header/);
	assert.match(run(id, "one.jsonl").stderr, /EEXIST/, "an existing file should not be overwritten");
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
	assert.throws(() => applyNow(session, batch, { holders }), /Nothing written: the session changed while the batch was being checked/);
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
	const history = join(directory, "history.jsonl");
	const run = spawnSync(script, ["read", session, history], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert.equal(run.status, 0, run.stderr);
	assert(existsSync(history));
	const usage = spawnSync(script, ["--help"], { cwd: directory, encoding: "utf8", env: environmentOf(directory) });
	assert.match(usage.stderr, /^Usage:\n {2}offline\.sh read/);
});
