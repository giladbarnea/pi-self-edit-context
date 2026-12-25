import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { runAgent } from "./fixtures/run-agent.mjs";

// The scripted model has a 1,000,000-token window; SCRIPTED_MODEL_PROMPT_TOKENS fixes the provider's count, so Pi's meter reads about that.
const textOf = (message) => message.content.map((block) => block.text ?? "").join("");
const results = (context, toolName) => context.filter((message) => message.role === "toolResult" && message.toolName === toolName);
const CODEMODE = ["-e", "builtin:codemode", "--tools", "+codemode"];
// A long first message makes the outline about 1k tokens, so a meter half an outline under the limit leaves wide margins.
const LONG_PROMPT = `ORIGINAL-REQUEST: ${"lorem ipsum ".repeat(300)}`;

function lastResult(script, toolName, promptTokens, { settings = {}, environment = {}, prompt = "ORIGINAL-REQUEST: anything", args = [] } = {}) {
	const { contextAfterEdit } = runAgent(script, prompt, { SCRIPTED_MODEL_PROMPT_TOKENS: String(promptTokens), ...environment }, { settings, args });
	return results(contextAfterEdit, toolName).at(-1);
}

const outlineResult = (promptTokens, settings = {}, environment = {}, prompt = undefined) => lastResult("outline-guard", "context_outline", promptTokens, { settings, environment, prompt });

const REFUSAL = /^Outline refused: it would bring your context to ([\d,]+) tokens, past the ([\d,]+) limit\. Write it to a file from Code Mode without printing it, and have subagents read the file for you\.$/;
const count = (digits) => Number(digits.replaceAll(",", ""));

/** The total and the limit a refusal names, in tokens; fails unless the result is exactly the approved refusal. */
function refusal(result) {
	assert.equal(result.isError, true, `should be refused: ${textOf(result).slice(0, 300)}`);
	const [, total, limit] = textOf(result).match(REFUSAL) ?? assert.fail(`not the approved refusal: ${textOf(result).slice(0, 300)}`);
	return { total: count(total), limit: count(limit) };
}

const assertOutline = (result, label) => {
	assert.equal(result.isError, false, `${label}: ${textOf(result).slice(0, 300)}`);
	assert.match(textOf(result), /^\d+ entries shown/, `${label}: the outline itself should reach the model`);
};

/** The outline's size as Pi's meter counts a tool result, from one that passes, and a provider count half an outline under the 90% limit. */
function halfAnOutlineUnder(prompt) {
	const passing = outlineResult(800_000, {}, {}, prompt);
	assertOutline(passing, "the calibration run");
	const outlineTokens = Math.ceil(textOf(passing).length / 4);
	// The meter adds a few tokens for the reply; half the outline's size leaves room for them on both sides of the 900,000 limit.
	return { outlineTokens, promptTokens: 900_000 - Math.floor(outlineTokens / 2) };
}

test("an outline that would bring the context to the limit is refused with the approved text, the total and the limit", () => {
	const { total, limit } = refusal(outlineResult(950_000));
	assert.ok(total > 950_000 && total < 960_000, `the total should be the meter plus the outline: ${total}`);
	assert.equal(limit, 900_000, "on a 1,000,000-token window with Pi's default reserve, the 90% limit binds");
});

test("an outline exactly at the limit is refused, and one token under it is not", () => {
	// Calibrate: the refusal at 950,000 gives what the outline and the reply add on top of the provider's count.
	const added = refusal(outlineResult(950_000)).total - 950_000;
	const settings = { selfEditContext: { outlineGuardPercent: 95 } };
	assert.deepEqual(refusal(outlineResult(950_000 - added, settings)), { total: 950_000, limit: 950_000 }, "the calibration should land exactly on the limit");
	assertOutline(outlineResult(950_000 - added - 1, settings), "one token under the limit");
});

test("the outline's own size counts: under the limit by the meter alone, it is refused when the outline brings it there", () => {
	const { outlineTokens, promptTokens } = halfAnOutlineUnder();
	assert.ok(outlineTokens > 40, `the outline should be large enough to decide the case: ~${outlineTokens}`);
	const { total } = refusal(outlineResult(promptTokens));
	const meter = total - outlineTokens;
	assert.ok(meter < 900_000, `the meter alone should be under the limit: ${meter}`);
	assert.ok(meter >= promptTokens && meter < promptTokens + 50, `the total should be the provider's count, a few tokens for the reply and the outline: ${total}`);
});

// A 200,000-token window with a 64,000-token reserve: Pi compacts past 136,000, below 90% of the window (180,000).
const SMALL_WINDOW = { SCRIPTED_MODEL_CONTEXT_WINDOW: "200000" };
const BIG_RESERVE = { compaction: { reserveTokens: 64_000 } };

test("when Pi's compaction point comes before the percent, the outline that crosses it is refused and the refusal names it as the limit", () => {
	assert.equal(refusal(outlineResult(140_000, BIG_RESERVE, SMALL_WINDOW)).limit, 136_000);
	assertOutline(outlineResult(120_000, BIG_RESERVE, SMALL_WINDOW), "under the compaction point");
});

test("the compaction point follows Pi's own compaction settings: a model override, and none when compaction is off", () => {
	const override = { compaction: { reserveTokens: 16_384, modelOverrides: { "scripted/agent": { reserveTokens: 64_000 } } } };
	assert.equal(refusal(outlineResult(140_000, override, SMALL_WINDOW)).limit, 136_000, "the model's override reserve should bind");
	assertOutline(outlineResult(140_000, { compaction: { enabled: false, reserveTokens: 64_000 } }, SMALL_WINDOW), "with compaction off, only the 90% limit");
});

test("well under the default limit, the outline is returned as before", () => {
	assertOutline(outlineResult(800_000), "at 80% of the window");
});

test("the person's setting moves the limit", () => {
	assertOutline(outlineResult(950_000, { selfEditContext: { outlineGuardPercent: 97 } }), "under a 97% limit");
	assert.equal(refusal(outlineResult(500_000, { selfEditContext: { outlineGuardPercent: 40 } })).limit, 400_000);
});

test("an outline a Code Mode script only holds as a value is not refused, where the same outline asked for directly is", () => {
	const { outlineTokens, promptTokens } = halfAnOutlineUnder(LONG_PROMPT);
	refusal(outlineResult(promptTokens, {}, {}, LONG_PROMPT));
	const script = lastResult("outline-guard-codemode-value", "codemode", promptTokens, { prompt: LONG_PROMPT, args: CODEMODE });
	assert.equal(script.isError, false, textOf(script).slice(0, 300));
	const length = Number(textOf(script).match(/VALUE-ONLY: (\d+)/)?.[1]);
	assert.ok(Math.ceil(length / 4) >= outlineTokens - 5, `the script should hold the whole outline: ${textOf(script)}`);
});

test("a Code Mode script that prints an outline is refused when its output would bring the context to the limit", () => {
	const { promptTokens } = halfAnOutlineUnder(LONG_PROMPT);
	refusal(lastResult("outline-guard-codemode-print", "codemode", promptTokens, { prompt: LONG_PROMPT, args: CODEMODE }));
	const under = lastResult("outline-guard-codemode-print", "codemode", 800_000, { prompt: LONG_PROMPT, args: CODEMODE });
	assert.equal(under.isError, false, textOf(under).slice(0, 300));
	assert.match(textOf(under), /\d+ entries shown/, "under the limit, the printed outline should reach the model");
});

test("past the limit, the advised workflow passes: a script writes the outline to a file and prints only a word", () => {
	const { contextAfterEdit, sessionFile } = runAgent("outline-guard-codemode-write", "ORIGINAL-REQUEST: anything", { SCRIPTED_MODEL_PROMPT_TOKENS: "950000" }, { args: CODEMODE });
	const script = results(contextAfterEdit, "codemode").at(-1);
	assert.equal(script.isError, false, textOf(script).slice(0, 300));
	assert.match(textOf(script), /WROTE/);
	const file = join(dirname(sessionFile), "outline.txt");
	assert.ok(existsSync(file), "the script should have written the outline");
	assert.match(readFileSync(file, "utf8"), /^\d+ entries shown/);
});

test("past the limit, a script that prints part of an outline is refused", () => {
	refusal(lastResult("outline-guard-codemode-partial", "codemode", 950_000, { args: CODEMODE }));
});

test("past the limit, results that carry no outline pass: a read, and a script that never asks for one", () => {
	const { contextAfterEdit } = runAgent("outline-guard-other-results", "ORIGINAL-REQUEST: anything", { SCRIPTED_MODEL_PROMPT_TOKENS: "950000" }, { args: CODEMODE });
	for (const toolName of ["read", "codemode"]) {
		const result = results(contextAfterEdit, toolName).at(-1);
		assert.equal(result.isError, false, `${toolName}: ${textOf(result).slice(0, 300)}`);
	}
	assert.match(textOf(results(contextAfterEdit, "codemode").at(-1)), /PLAIN/);
});

test("a malformed setting refuses every outline and names the setting to fix", () => {
	const result = outlineResult(10_000, { selfEditContext: { outlineGuardPercent: "90%" } });
	assert.equal(result.isError, true, `${textOf(result).slice(0, 300)}`);
	assert.match(textOf(result), /selfEditContext\.outlineGuardPercent in Pi's settings must be a number above 0 and at most 100, not "90%"/);
});

/** One run: a read, then an outline shown, one refused and one failed; folding the read auto-folds all three. Their notes, in order, as an outline with {hidden: true} shows them. */
let autoFolded;
function autoFoldedOutlines() {
	if (autoFolded) return autoFolded;
	const { contextAfterEdit, entries } = runAgent("auto-fold-refused-outline", "ORIGINAL-REQUEST: anything");
	const [read, shown] = entries.filter((entry) => entry.type === "message" && entry.message.role === "assistant");
	const outlineResults = entries.filter((entry) => entry.type === "message" && entry.message.toolName === "context_outline").slice(0, 3);
	assert.deepEqual(outlineResults.map((entry) => entry.message.isError), [false, true, true], "the three outlines should be shown, refused and failed");
	refusal(outlineResults[1].message);
	const readResult = entries.find((entry) => entry.type === "message" && entry.message.toolCallId === read.message.content[0].id);
	const hiddenOutline = textOf(results(contextAfterEdit, "context_outline").at(-1));
	const notes = [...hiddenOutline.matchAll(/^- fold \S+, .*? est\. hidden: (.*)$/gm)].map(([, note]) => note).filter((note) => note !== "READ-NOTE");
	assert.equal(notes.length, 3, `all three outlines should be folded: ${JSON.stringify(notes)}`);
	autoFolded = { notes, shownId: shown.id, readId: read.id, readResultId: readResult.id };
	return autoFolded;
}
const TIME = "\\d\\d:\\d\\d";

test("an auto-folded outline the guard refused says it was refused", () => {
	const [, note] = autoFoldedOutlines().notes;
	assert.match(note, new RegExp(`^\\[context_outline result folded at ${TIME}\\. It was taken at ${TIME} and was refused\\.\\]$`));
});

test("an auto-folded outline that failed says it failed", () => {
	const [, , note] = autoFoldedOutlines().notes;
	assert.match(note, new RegExp(`^\\[context_outline result folded at ${TIME}\\. It was taken at ${TIME} and failed\\.\\]$`));
});

test("an auto-folded outline that was shown keeps its note", () => {
	const { notes: [note], shownId, readId, readResultId } = autoFoldedOutlines();
	assert.match(note, new RegExp(`^\\[context_outline result folded at ${TIME}\\. It was taken at ${TIME} and showed \\d+ entries \\(~[\\d.]+k? est\\.\\)\\. When folded, 2 of the entries it lists were removed \\(~\\d+ est\\.\\): the earliest ${readId}, the latest ${readResultId}\\. \\{"restore": "${shownId}"\\} brings this outline back; context_outline \\{"hidden": true\\} shows what edits removed\\.\\]$`));
});
