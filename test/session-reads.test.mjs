// In a very long session, each time Pi rebuilds the context from the whole session costs tens of milliseconds. Self Edit must not cause that in rounds without an edit.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "./fixtures/run-agent.mjs";

const counter = new URL("./fixtures/count-reads.ts", import.meta.url).pathname;

/** The run, and how often the context was rebuilt in each of its rounds. */
function countReads(script, options = {}) {
	const log = join(mkdtempSync(join(tmpdir(), "self-edit-reads-")), "reads.log");
	const run = runAgent(script, "ORIGINAL-REQUEST: anything", { READS_LOG: log }, { args: ["-e", counter], ...options });
	return { ...run, rounds: readFileSync(log, "utf8").trim().split("\n").map(Number) };
}

test("while no edit waits, a round rebuilds the context no more often than in a Pi without Self Edit", () => {
	const { rounds } = countReads("read-rounds");
	const without = countReads("read-rounds", { selfEdit: false }).rounds;
	assert.equal(without.length, 6, `five rounds and the end: ${without}`);
	assert.ok(without.slice(1).every((reads) => reads > 0), `the count should see Pi's own work: ${without}`);
	assert.deepEqual(rounds, without);
});

test("after an edit was applied, the rounds are as cheap again", () => {
	const { rounds, contextAfterEdit } = countReads("edit-then-read-rounds");
	assert.ok(contextAfterEdit.some((message) => message.role === "user" && JSON.stringify(message.content).includes("SHORTER")), "the edit should be applied");
	const without = countReads("read-rounds", { selfEdit: false }).rounds;
	assert.deepEqual(rounds.slice(-3), without.slice(-3), `every round: ${rounds}; without Self Edit: ${without}`);
});
