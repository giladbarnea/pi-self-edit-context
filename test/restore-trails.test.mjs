// A fit-time record identifies its own members. Entry restore never follows range membership.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "./fixtures/run-agent.mjs";

const READS = Array(8).fill("read");
const textOf = (message) => (typeof message.content === "string" ? message.content : message.content.map((block) => block.text ?? "").join(""));

/** Run a plan script (see planSteps in the scripted model); `session` and `symbolsPath` continue an earlier run after a reload. */
function runPlan(plan, { session, symbolsPath = join(mkdtempSync(join(tmpdir(), "trail-symbols-")), "symbols.json") } = {}) {
	const run = runAgent("plan", "ORIGINAL-REQUEST: anything", { SCRIPTED_MODEL_PLAN: JSON.stringify(plan), SCRIPTED_MODEL_SYMBOLS: symbolsPath }, { session });
	const ids = JSON.parse(readFileSync(symbolsPath, "utf8"));
	const reports = run.entries.filter((entry) => entry.type === "message" && entry.message.toolName === "edit_context").map((entry) => textOf(entry.message));
	return { ...run, contexts: run.contexts.slice(session ? 1 : 0), ids, session: run.sessionFile, symbolsPath, reports };
}

/** The reads and results a context holds as stored (by tool call ID), and the text of every note: messages with no call or result. */
function seen(context, { entries, ids }) {
	const byId = new Map(entries.map((entry) => [entry.id, entry]));
	const callIdOf = (read) => byId.get(ids[read]).message.content[0].id;
	const reads = Object.keys(ids).filter((symbol) => /^A\d+$/.test(symbol));
	const calls = context.flatMap((message) => (message.role === "assistant" ? message.content.filter((block) => block.type === "toolCall").map((block) => block.id) : []));
	const results = context.flatMap((message) => (message.role === "toolResult" ? [message.toolCallId] : []));
	const present = reads.flatMap((read) => [
		...(calls.includes(callIdOf(read)) ? [read] : []),
		...(results.includes(callIdOf(read)) ? [read.replace("A", "R")] : []),
	]);
	const notes = context.filter((message) => message.role !== "toolResult" && !(message.content instanceof Array && message.content.some((block) => block.type === "toolCall"))).map(textOf);
	return { present, notes, calls };
}

const everything = (except = []) => Array.from({ length: 8 }, (_, index) => [`A${index + 1}`, `R${index + 1}`]).flat().filter((symbol) => !except.includes(symbol));

function assertApplied(reports) {
	for (const report of reports) assert.match(report, /^Applied/, `every batch should apply: ${report}`);
}

const fold = (from, to, note, summary) => ({ ops: [{ foldRange: { from, to, note, summary } }] });
const rangeId = (run, note) => run.entries.find(entry => entry.customType === "self-edit-context.range" && entry.data.note === note).id;
const restoreRange = (run, note) => ({ ops: [{ restoreRange: rangeId(run, note) }] });

for (const summary of [undefined, "TAKEAWAY"]) {
	test(`range survives a reload and a partial restore without leaking the note (summary=${summary})`, () => {
		const run = runPlan([...READS, fold("@A2", "@R4", "INDEX", summary)]);
		assertApplied(run.reports);
		const folded = seen(run.contextAfterEdit, run);
		assert.deepEqual(folded.present, everything(["A2", "R2", "A3", "R3", "A4", "R4"]));
		assert(!folded.notes.includes("INDEX"));
		assert.equal(folded.notes.filter(text => text === "TAKEAWAY").length, summary ? 1 : 0);
		const partial = runPlan([{ ops: [{ restore: "@A2" }] }, { ops: [{ restore: "@R3" }] }], run);
		assertApplied(partial.reports);
		assert.deepEqual(seen(partial.contexts[0], partial).present, everything(["A3", "R3", "A4", "R4"]));
		assert.deepEqual(seen(partial.contextAfterEdit, partial).present, everything(["A4", "R4"]));
		const full = runPlan([restoreRange(run, "INDEX")], partial);
		assertApplied(full.reports);
		assert.deepEqual(seen(full.contextAfterEdit, full).present, everything());
	});
}

test("nested folds restore only their actual members, even when the outer fold hides the summary", () => {
	const nested = runPlan([...READS, fold("@A2", "@R4", "inner", "summary"), fold("@A1", "@R5", "outer")]);
	assertApplied(nested.reports);
	const run = runPlan([restoreRange(nested, "outer"), restoreRange(nested, "inner")], nested);
	assertApplied(run.reports);
	assert.deepEqual(seen(run.contexts[0], run).present, everything(["A3", "R3", "A4", "R4"]));
	assert.deepEqual(seen(run.contextAfterEdit, run).present, everything());
});

test("a range never restores entries already absent when it was folded", () => {
	const folded = runPlan([...READS, fold("@A3", "@R3", "gap"), fold("@A1", "@R5", "wide"), fold("@A6", "@R7", "neighbor")]);
	assertApplied(folded.reports);
	const restored = runPlan([restoreRange(folded, "wide"), restoreRange(folded, "gap"), restoreRange(folded, "neighbor")], folded);
	assertApplied(restored.reports);
	assert.deepEqual(seen(restored.contexts[0], restored).present, everything(["A3", "R3", "A6", "R6", "A7", "R7"]));
	assert.deepEqual(seen(restored.contexts[1], restored).present, everything(["A6", "R6", "A7", "R7"]));
	assert.deepEqual(seen(restored.contextAfterEdit, restored).present, everything());
});

test("fold then partial restore yields the same membership within one batch or across turns", () => {
	const first = fold("@A2", "@R4", "index");
	const restore = { restore: "@A3" };
	const together = runPlan([...READS, { ops: [...first.ops, restore] }]);
	const apart = runPlan([...READS, first, { ops: [restore] }]);
	for (const run of [together, apart]) {
		assertApplied(run.reports);
		assert.deepEqual(seen(run.contextAfterEdit, run).present, everything(["A2", "R2", "A4", "R4"]));
		const full = runPlan([restoreRange(run, "index")], run);
		assertApplied(full.reports);
		assert.deepEqual(seen(full.contextAfterEdit, full).present, everything());
	}
});

test("removing a result alone fails, but removing its call and result in one batch is valid", () => {
	const remove = { id: "@R2", replacement: null };
	const run = runPlan([...READS, { ops: [remove] }, { ops: [remove, { id: "@A2", replacement: null }] }]);
	assert.match(run.reports[0], new RegExp(`call ${run.ids.A2}\\.c0 would lose its result`));
	assertApplied(run.reports.slice(1));
	assert.deepEqual(seen(run.contextAfterEdit, run).present, everything(["A2", "R2"]));
});

test("restoreRange rejects an ordinary entry ID", () => {
	const run = runPlan([...READS, { ops: [{ restoreRange: "@A1" }] }]);
	assert.match(run.reports[0], /not an available fold ID/);
	assert.deepEqual(seen(run.contextAfterEdit, run).present, everything());
});
