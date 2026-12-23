// offline.sh fits a stopped session: the session's next request has the new window, and a refused batch leaves the file as it was.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { apply, holdersOf, writesOf } from "../offline.ts";
import { rejectionsPerRequest } from "./fixtures/anthropic-request.mjs";
import { batchFor, command, endAfterTest, entriesOf, environmentOf, messagesOf, nextRequest, offline, pi, room, rowsOf, sessionIn, startPi, stoppedSession, targetArguments, turn, waitUntil } from "./fixtures/offline-session.mjs";

/** Run apply and require that it fails for this reason and leaves the session byte for byte as it was. */
function assertRefused(directory, session, batch, reason, options) {
	const before = readFileSync(session);
	const run = offline(directory, ["apply", session, batch], options);
	assert.match(run.stderr, reason);
	assert.equal(run.code, 1);
	assert(readFileSync(session).equals(before), "a refused batch changed the session");
}

/** A PATH with only the tools the take-back command needs, and an lsof that runs this script; no script means no lsof. */
function pathWithLsof(script) {
	const bin = mkdtempSync(join(tmpdir(), "offline-bin-"));
	for (const tool of ["sh", "wc", "tail", "truncate"]) symlinkSync(execFileSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).trim(), join(bin, tool));
	if (script) writeFileSync(join(bin, "lsof"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return bin;
}

const NOBODY = "exit 1";

/** Run the take-back command that apply printed. Without a PATH of its own, its lsof says that nobody has the file open. */
function takeBack(said, PATH = pathWithLsof(NOBODY)) {
	return spawnSync("sh", ["-c", said.match(/^f='[^]*? fi$/m)[0]], { encoding: "utf8", env: { PATH } });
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

const failure = (code) => Object.assign(new Error(`${code}: made to fail`), { code });
/** A replacement that fails or acts differently on its nth call only. */
const onCall = (nth, act) => (original) => { let calls = 0; return (...args) => (++calls === nth ? act(original, args) : original(...args)); };
const failsOnCall = (nth, code = "EIO") => onCall(nth, () => { throw failure(code); });
const writesHalf = (original, [file, bytes, , , position]) => original(file, bytes, 0, Math.floor(bytes.length / 2), position ?? null);
const windowOf = (path) => JSON.stringify(SessionManager.open(path).buildSessionProjection().messages);

/** Apply without the command and its wait for a late Pi; give what it prints. */
function applyNow(session, batch) {
	const said = [];
	apply(session, batch, { waitSeconds: 0, say: (text) => said.push(text) });
	return said.join("\n");
}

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
	assert.match(applied.stdout, /^Adding \d+ records to .*\nIf this is interrupted, .*\nf=.*truncate .*\nApplied\. Don't start the session yet\. Waiting 10 seconds .*\nDone\./);
	assert(readFileSync(session).subarray(0, before.length).equals(before), "apply changed earlier bytes");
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

test("a write the disk cuts short is taken back", () => {
	const { directory, session } = stoppedSession();
	const [, second] = messagesOf(session, "user");
	const batch = batchFor(directory, session, { operations: [{ id: second.id, replacement: "x".repeat(3_000_000) }] });
	assertRefused(directory, session, batch, /Not applied: the disk took only part of the batch/, { limitBlocks: 1000 });
});

test("the printed command takes the edit back byte for byte, in a folder with a quote in its name", () => {
	const { directory, session: original } = stoppedSession();
	const folder = join(directory, "it's here");
	mkdirSync(folder);
	const session = join(folder, basename(original));
	renameSync(original, session);
	const before = readFileSync(session);
	const said = applyNow(session, batchFor(directory, session));
	const run = takeBack(said);
	assert.equal(run.status, 0, run.stderr);
	assert(readFileSync(session).equals(before));
});

test("the printed command refuses once the session has a newer turn, or while a Pi has it open", async () => {
	const { directory, session } = stoppedSession();
	const said = applyNow(session, batchFor(directory, session));
	turn(directory, "WORK-4 newer", { session });
	const newer = readFileSync(session);
	const run = takeBack(said);
	assert.equal(run.status, 1);
	assert.match(run.stderr, /Not taken back/);
	assert(readFileSync(session).equals(newer), "the newer turn was cut");

	if (spawnSync("lsof", ["-v"]).error) return;
	const other = stoppedSession();
	const saidOther = applyNow(other.session, batchFor(other.directory, other.session));
	const target = startPi(other.directory, { session: other.session });
	await target.ready();
	assert.equal(takeBack(saidOther, process.env.PATH).status, 1);
	await target.stop();
	assert.equal(takeBack(saidOther, process.env.PATH).status, 0);
});

test("wherever the write is interrupted, Pi has the whole new window or the old one, and the batch applies again", () => {
	const { directory, session } = stoppedSession();
	const before = readFileSync(session);
	const leaf = entriesOf(session).at(-1).id;
	const oldWindow = windowOf(session);
	const batch = batchFor(directory, session);
	applyNow(session, batch);
	const after = readFileSync(session);
	const newWindow = windowOf(session);
	const writes = writesOf(before.length, leaf, entriesOf(session).slice(entriesOf(session).findIndex(({ id }) => id === leaf) + 1));
	assert.notEqual(newWindow, oldWindow);

	let file = before;
	let cuts = 0;
	for (const [index, { position, bytes }] of writes.entries()) {
		const lengths = Array.from({ length: Math.min(150, bytes.length) }, (_, step) => Math.floor((step * bytes.length) / 150));
		// Also right after the first record, which would be valid JSON on its own.
		if (index < 2) lengths.push(writes[1].bytes.indexOf(10));
		for (const length of lengths) {
			const cut = Buffer.concat([file.subarray(0, position), bytes.subarray(0, length), file.subarray(position + length)]);
			writeFileSync(session, cut);
			assert.equal(windowOf(session), oldWindow, `write ${index + 1} cut after ${length} of ${bytes.length} bytes`);
			if (cuts++ % 60 === 0) {
				applyNow(session, batch);
				assert.equal(JSON.parse(windowOf(session)).length, JSON.parse(newWindow).length, `applying again after write ${index + 1} was cut at ${length}`);
			}
		}
		file = Buffer.concat([file.subarray(0, position), bytes, file.subarray(position + bytes.length)]);
	}
	assert(cuts > 200, `only ${cuts} cuts`);
	assert(file.equals(after), "the writes should give the file that apply gave");
});

test("the printed command refuses when lsof is missing or fails, since that doesn't mean that nobody has the session open", () => {
	const { directory, session } = stoppedSession();
	const said = applyNow(session, batchFor(directory, session));
	const applied = readFileSync(session);
	const unusable = { missing: undefined, failing: "echo 'lsof: no access' >&2; exit 1", killed: "kill -9 $$", "answering 0 without a name": "exit 0" };
	for (const [name, script] of Object.entries(unusable)) {
		const run = takeBack(said, pathWithLsof(script));
		assert.equal(run.status, 1, `lsof ${name}`);
		assert.match(run.stderr, /Not taken back: .*lsof is missing or failed/);
		assert(readFileSync(session).equals(applied), `lsof ${name}: the session was cut`);
	}
	assert.equal(takeBack(said).status, 0);
});

test("a write, sync or open that fails or does only part of its work: nothing is applied and the file is as before", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const before = readFileSync(session);
	const faults = {
		"the first write fails": { writeSync: failsOnCall(1, "ENOSPC") },
		"the first write is short": { writeSync: onCall(1, writesHalf) },
		"the second write fails": { writeSync: failsOnCall(2, "ENOSPC") },
		"the second write is short": { writeSync: onCall(2, writesHalf) },
		"the switch fails": { writeSync: failsOnCall(3) },
		"the switch writes nothing": { writeSync: onCall(3, () => 0) },
		"the first sync fails": { fsyncSync: failsOnCall(1) },
		"the second sync fails": { fsyncSync: failsOnCall(2) },
		"the last sync fails": { fsyncSync: failsOnCall(3) },
	};
	for (const [name, fault] of Object.entries(faults)) {
		assert.throws(() => replacing(fault, () => applyNow(session, batch)), /^Error: Not applied: /, name);
		assert(readFileSync(session).equals(before), `${name}: the file changed`);
	}
	applyNow(session, batch);
});

test("records that can't be removed after a failure are reported, and the window is whole", () => {
	const oldOrNew = [];
	for (const [name, fault] of Object.entries({
		"after a short second write": { writeSync: onCall(2, writesHalf) },
		"after the last sync": { fsyncSync: failsOnCall(3) },
	})) {
		const { directory, session } = stoppedSession();
		const before = JSON.parse(windowOf(session)).length;
		assert.throws(() => replacing({ ...fault, ftruncateSync: failsOnCall(1) }, () => applyNow(session, batchFor(directory, session))), /^Error: Not finished: .* could not be removed\. Stop any Pi that has the session, then run read/, name);
		oldOrNew.push(JSON.parse(windowOf(session)).length === before ? "old" : windowOf(session).includes("SUMMARY-OF-1") ? "new" : "broken");
	}
	assert.deepEqual(oldOrNew, ["old", "new"]);
});

test("another Pi's turn after the first write is not cut when the second write fails", () => {
	const { directory, session } = stoppedSession();
	const shortAfterTurn = onCall(2, (original, args) => {
		turn(directory, "WORK-4 meanwhile", { session, selfEdit: false });
		return writesHalf(original, args);
	});
	assert.throws(() => replacing({ writeSync: shortAfterTurn }, () => applyNow(session, batchFor(directory, session))), /^Error: Not finished: /);
	const window = windowOf(session);
	assert(window.includes("ANSWER to WORK-4 meanwhile") && window.includes("WORK-1 first"), window);
});

test("an error while closing the file doesn't call an applied batch not applied", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const written = new Set();
	const openSync = (original) => (path, flags, ...rest) => {
		const file = original(path, flags, ...rest);
		if (["a", "r+"].includes(flags)) written.add(file);
		return file;
	};
	const closeSync = (original) => (file) => {
		original(file);
		if (written.delete(file)) throw failure("EIO");
	};
	replacing({ openSync, closeSync }, () => applyNow(session, batch));
	assert(windowOf(session).includes("SUMMARY-OF-1"));
});

test("a session file that disappears just before the write is not created anew", () => {
	const { directory, session } = stoppedSession();
	assert.throws(() => apply(session, batchFor(directory, session), { waitSeconds: 0, say: () => rmSync(session, { force: true }) }), /ENOENT/);
	assert(!existsSync(session));
});

test("a take-back command that didn't get out whole stops apply before it writes", () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const before = readFileSync(session);
	const halfOut = (original) => (file, bytes, ...rest) => (file === 1 ? Math.floor(bytes.length / 2) : original(file, bytes, ...rest));
	assert.throws(() => replacing({ writeSync: halfOut }, () => apply(session, batch, { waitSeconds: 0 })), /The output took only part/);
	assert(readFileSync(session).equals(before));
});

test("a check that fails after the write says that the batch is applied", () => {
	const { directory, session } = stoppedSession();
	let looks = 0;
	const holders = () => {
		if (++looks === 3) throw new Error("lsof could not check");
		return [];
	};
	assert.throws(() => apply(session, batchFor(directory, session), { holders, waitSeconds: 0, say: () => {} }), /^Error: Applied, but the check afterwards failed: lsof could not check\. Make sure that no Pi has the session open, then run read/);
	assert(windowOf(session).includes("SUMMARY-OF-1"));
});

test("an lsof that is missing, fails or is killed is not taken for \"nobody\"", () => {
	const { session } = stoppedSession();
	const answer = (script) => replacing({ PATH: () => pathWithLsof(script) }, () => holdersOf(session), process.env);
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
	try {
		assert.deepEqual(answer(NOBODY), []);
		assert.deepEqual(answer("printf 'p12\\ncpi\\nf5\\n'"), [{ pid: 12, name: "pi" }]);
		for (const script of [undefined, "echo 'lsof: no access' >&2; exit 1", "kill -9 $$", "exit 0"]) assert.throws(() => answer(script), /lsof could not check who has/, String(script));
	} finally { Object.defineProperty(process, "platform", platform); }
});

test("on Linux, a descriptor that closes during the look doesn't hide a process, and an unexpected error is not \"nobody\"", { skip: process.platform !== "linux" }, async () => {
	const { session } = stoppedSession();
	const tail = endAfterTest(spawn("tail", ["-f", session], { stdio: "ignore" }));
	waitUntil("tail to open the session", () => holdersOf(session).length > 0);
	const firstOfEachGone = (original) => (path) => { if (path.endsWith("/fd/0")) throw failure("ENOENT"); return original(path); };
	assert.deepEqual(replacing({ readlinkSync: firstOfEachGone }, () => holdersOf(session)).map(({ pid }) => pid), [tail.pid]);
	assert.throws(() => replacing({ readlinkSync: failsOnCall(1, "EMFILE") }, () => holdersOf(session)), /EMFILE/);
	tail.kill();
	await new Promise((resolve) => tail.on("close", resolve));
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
	let checks = 0;
	const holders = (path) => {
		if (++checks === 2) turn(directory, "WORK-4 meanwhile", { session, selfEdit: false });
		return holdersOf(path);
	};
	assert.throws(() => apply(session, batch, { holders }), /Nothing written: the session changed while the batch was being checked/);
	assert(!entriesOf(session).some(({ type }) => type === "context_edit"));
});

test("a turn that lands between the last check and the write is kept, and nothing is applied", () => {
	const { directory, session } = stoppedSession();
	let withTurn;
	const say = () => {
		turn(directory, "WORK-4 meanwhile", { session, selfEdit: false });
		withTurn = readFileSync(session);
	};
	assert.throws(() => apply(session, batchFor(directory, session), { waitSeconds: 0, say }), /Not applied: something else wrote to the session at the same moment/);
	assert(readFileSync(session).equals(withTurn));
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
