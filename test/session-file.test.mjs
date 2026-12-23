// A Pi with Self Edit shows that it has its session open, so an offline edit is refused, or reported when that Pi read the session just before it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { apply, holdersOf } from "../offline.ts";
import { batchFor, command, endAfterTest, environmentOf, nextRequest, offline, pi, room, sessionIn, startPi, stoppedSession, targetArguments, waitUntil } from "./fixtures/offline-session.mjs";

const holds = (session, { child }) => holdersOf(session).some(({ pid }) => pid === child.pid);

const applyNow = (session, batch, options = {}) => apply(session, batch, { waitSeconds: 0, say: () => {}, ...options });

test("a running Pi's session is refused until that Pi ends, however it ends", async () => {
	for (const signal of ["SIGTERM", "SIGKILL"]) {
		const { directory, session } = stoppedSession();
		const batch = batchFor(directory, session);
		const target = startPi(directory, { session });
		await target.ready();
		const before = readFileSync(session);
		const run = offline(directory, ["apply", session, batch]);
		assert.match(run.stderr, new RegExp(`^Nothing written: process ${target.child.pid} \\(.+\\) has this session open\\. Stop it first`));
		assert(readFileSync(session).equals(before));
		target.child.kill(signal);
		await target.exited;
		applyNow(session, batch);
		assert(nextRequest(directory, session).fitted);
	}
});

test("a new session is held from its first turn on, and a replaced file from the next turn on", async () => {
	const directory = room();
	const target = startPi(directory);
	await target.ready();
	await target.prompt("WORK-1 first");
	const session = sessionIn(directory);
	assert(holds(session, target), "the new session is not held");
	copyFileSync(session, `${session}.copy`);
	renameSync(`${session}.copy`, session);
	await target.prompt("WORK-2 next");
	assert(holds(session, target), "the replaced file is not held");
	await target.stop();
});

test("a Pi that starts while the batch is being checked: nothing is written", async () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	const before = readFileSync(session);
	let checks = 0;
	let target;
	const holders = (path) => {
		if (++checks === 2) {
			target = startPi(directory, { session });
			waitUntil("Pi to open the session", () => holds(session, target));
		}
		return holdersOf(path);
	};
	assert.throws(() => applyNow(session, batch, { holders }), /Nothing written: process \d+/);
	assert(readFileSync(session).equals(before));
	await target.stop();
});

test("a Pi that starts between the last check and the write: apply reports it, and the edit stays", async () => {
	const { directory, session } = stoppedSession();
	const batch = batchFor(directory, session);
	let checks = 0;
	let target;
	const holders = (path) => {
		const found = holdersOf(path);
		if (++checks === 2) {
			target = startPi(directory, { session });
			waitUntil("Pi to open the session", () => holds(session, target));
		}
		return found;
	};
	assert.throws(() => applyNow(session, batch, { holders }), /^Error: Applied, but process \d+ \(.+\) opened this session at the same moment\. If it is a Pi, it may have the old window: stop it, then run read/);
	await target.stop();
	assert(nextRequest(directory, session).fitted);
});

/** Start Pi, and start `apply` once it has read the session. Let that Pi go on only when `apply` is waiting after its write. */
async function applyWhileStarting(directory, session, start) {
	const gate = join(directory, "gate");
	const target = start({ TARGET_GATE: gate });
	waitUntil("Pi to read the session", () => existsSync(`${gate}.waiting`));
	const applying = spawn(command, ["apply", session, batchFor(directory, session)], { cwd: directory, env: environmentOf(directory), stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	for (const stream of [applying.stdout, applying.stderr]) {
		stream.on("data", (data) => {
			output += data;
			if (output.includes("Waiting")) writeFileSync(gate, "");
		});
	}
	const code = await new Promise((resolve) => applying.on("close", resolve));
	return { target, code, output };
}

test("a Pi that read the session before the write and opens the file after it is reported, and the edit stays", async () => {
	const { directory, session } = stoppedSession();
	const { target, code, output } = await applyWhileStarting(directory, session, (environment) => startPi(directory, { session }, environment));
	assert.match(output, new RegExp(`Applied, but process ${target.child.pid} \\(.+\\) opened this session at the same moment`));
	assert.equal(code, 1);
	await target.stop();
	assert(nextRequest(directory, session).fitted);
});

test("a Pi that read the session before the write and took a turn from the old window is reported, and the batch applies again", async () => {
	const { directory, session } = stoppedSession();
	const again = batchFor(directory, session);
	const { target, code, output } = await applyWhileStarting(directory, session, (environment) =>
		endAfterTest(spawn(pi, ["-p", ...targetArguments(directory, { session }), "WORK-4 stale"], { cwd: directory, env: environmentOf(directory, environment), stdio: "ignore" })));
	if (target.exitCode === null) await new Promise((resolve) => target.on("close", resolve));
	assert.match(output, /Applied, but something else wrote to the session at the same moment/);
	assert.equal(code, 1);
	applyNow(session, again);
	const { fitted, text } = nextRequest(directory, session);
	assert(fitted && text.includes("ANSWER to WORK-4 stale"), text);
});

test("the current session stays held after /tree and /reload, and only the new one after a switch", async () => {
	const { directory, session } = stoppedSession();
	const other = stoppedSession().session;
	const target = startPi(directory, { session });
	await target.ready();
	target.send({ type: "prompt", message: "/back-and-reload" });
	await target.prompt("WORK-5 from the older point");
	assert(holds(session, target), "the session is not held after /reload");
	target.send({ type: "switch_session", sessionPath: other });
	await new Promise((resolve) => setImmediate(resolve));
	waitUntil("the switch", () => target.output().includes('"command":"switch_session"'));
	assert(holds(other, target), "the new session is not held");
	assert(!holds(session, target), "the old session is still held");
	await target.stop();
});
