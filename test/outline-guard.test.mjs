import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "./fixtures/run-agent.mjs";

// The scripted model has a 1,000,000-token window; SCRIPTED_MODEL_PROMPT_TOKENS fixes the provider's count, so Pi's meter reads about that.
const textOf = (message) => message.content.map((block) => block.text ?? "").join("");
const results = (context, toolName) => context.filter((message) => message.role === "toolResult" && message.toolName === toolName);

function outlineResult(promptTokens, settings = {}) {
	const { contextAfterEdit } = runAgent("outline-guard", "ORIGINAL-REQUEST: anything", { SCRIPTED_MODEL_PROMPT_TOKENS: String(promptTokens) }, { settings });
	return results(contextAfterEdit, "context_outline").at(-1);
}

/** The context the refusal says the outline would bring, in tokens. */
function wouldBring(result) {
	const total = textOf(result).match(/would bring your context to ([\d,]+) tokens/)?.[1];
	assert.ok(total, `not a refusal with its numbers: ${textOf(result)}`);
	return Number(total.replaceAll(",", ""));
}

const assertOutline = (result, label) => {
	assert.equal(result.isError, false, `${label}: ${textOf(result)}`);
	assert.match(textOf(result), /^\d+ entries shown/, `${label}: the outline itself should reach the model`);
};

test("an outline that would bring the context to the limit is refused with the numbers and the way around it", () => {
	const result = outlineResult(950_000);
	assert.equal(result.isError, true, `the outline should be refused: ${textOf(result).slice(0, 300)}`);
	const text = textOf(result);
	assert.doesNotMatch(text, /entries shown/, "a refusal must not carry the outline");
	const total = wouldBring(result);
	assert.ok(total > 950_000 && total < 960_000, `the total should be the meter plus the outline: ${text}`);
	for (const fact of [/of the model's 1,000,000-token window/, /the 90% limit/, /selfEditContext\.outlineGuardPercent/, /Your context is 95\d,\d{3} tokens by Pi's usage meter, and this outline is ~[1-9]\d* est\. tokens/, /Code Mode/, /tools\.write/, /tools\.context_outline\(\{\}\)/, /subagents/]) {
		assert.match(text, fact, `refusal: ${text}`);
	}
});

test("an outline exactly at the limit is refused, and one token under it is not", () => {
	// Calibrate: the refusal at 950,000 gives what the outline and the reply add on top of the provider's count.
	const added = wouldBring(outlineResult(950_000)) - 950_000;
	const settings = { selfEditContext: { outlineGuardPercent: 95 } };
	const atLimit = outlineResult(950_000 - added, settings);
	assert.equal(wouldBring(atLimit), 950_000, `the calibration should land exactly on the limit: ${textOf(atLimit)}`);
	assert.equal(atLimit.isError, true);
	assertOutline(outlineResult(950_000 - added - 1, settings), "one token under the limit");
});

test("the outline's own size counts: under the limit by the meter alone, it is refused when the outline brings it there", () => {
	// Calibrate without the guard: a passing outline at 800.0k has the same text length as one at 899.9k, and Pi counts ~4 characters per token.
	const passing = outlineResult(800_000);
	assertOutline(passing, "the calibration run");
	const outlineTokens = Math.ceil(textOf(passing).length / 4);
	assert.ok(outlineTokens > 40, `the outline should be large enough to decide the case: ~${outlineTokens}`);
	// The meter adds a few tokens for the reply; half the outline's size leaves room for them on both sides of the 900,000 limit.
	const refused = outlineResult(900_000 - Math.floor(outlineTokens / 2));
	assert.equal(refused.isError, true, `the outline should tip the context over: ${textOf(refused).slice(0, 300)}`);
	const [, meter, estimate] = textOf(refused).match(/Your context is ([\d,]+) tokens by Pi's usage meter, and this outline is ~([\d,]+) est\. tokens/);
	const [meterTokens, estimateTokens] = [meter, estimate].map((count) => Number(count.replaceAll(",", "")));
	assert.ok(meterTokens < 900_000, `the meter alone should be under the limit: ${meterTokens}`);
	assert.equal(estimateTokens, outlineTokens, "the refusal should count the outline as Pi counts a tool result");
	assert.equal(wouldBring(refused), meterTokens + estimateTokens);
});

test("well under the default limit, the outline is returned as before", () => {
	assertOutline(outlineResult(800_000), "at 80% of the window");
});

test("the person's setting moves the limit", () => {
	const settings = { selfEditContext: { outlineGuardPercent: 97 } };
	assertOutline(outlineResult(950_000, settings), "under a 97% limit");
	const refused = outlineResult(500_000, { selfEditContext: { outlineGuardPercent: 40 } });
	assert.equal(refused.isError, true, `a 40% limit should refuse at 50%: ${textOf(refused).slice(0, 300)}`);
	assert.match(textOf(refused), /the 40% limit/);
});

test("an outline a Code Mode script asks for is a value, not context, so it is not refused", () => {
	const { contextAfterEdit } = runAgent("outline-guard-codemode", "ORIGINAL-REQUEST: anything", { SCRIPTED_MODEL_PROMPT_TOKENS: "950000" }, { args: ["-e", "builtin:codemode", "--tools", "+codemode"] });
	assert.equal(results(contextAfterEdit, "context_outline").at(-1).isError, true, "the direct call in the same message should be refused");
	const script = textOf(results(contextAfterEdit, "codemode").at(-1));
	assert.match(script, /NESTED-OUTLINE: \d+ entries shown/, `the script should get the outline: ${script}`);
});

test("a malformed setting refuses every outline and names the setting to fix", () => {
	const result = outlineResult(10_000, { selfEditContext: { outlineGuardPercent: "90%" } });
	assert.equal(result.isError, true, `${textOf(result).slice(0, 300)}`);
	assert.match(textOf(result), /selfEditContext\.outlineGuardPercent in Pi's settings must be a number above 0 and at most 100, not "90%"/);
});
