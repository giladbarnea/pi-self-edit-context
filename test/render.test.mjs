import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runAgent } from "./fixtures/run-agent.mjs";

const root = new URL("..", import.meta.url).pathname;

/** Answers render requests inside one real Pi process (test/fixtures/render-probe.ts), since index.ts loads only through Pi's extension loader. */
function ask(requests) {
	const directory = mkdtempSync(join(tmpdir(), "self-edit-render-"));
	const [requestFile, answerFile] = [join(directory, "requests.json"), join(directory, "answers.json")];
	writeFileSync(requestFile, JSON.stringify(requests));
	const run = spawnSync(
		join(root, "node_modules/.bin/pi"),
		["--mode", "rpc", "--no-session", "--no-extensions", "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "-e", join(root, "test/fixtures/render-probe.ts")],
		{ cwd: directory, encoding: "utf8", input: '{"id":"state","type":"get_state"}\n', env: { PATH: process.env.PATH, HOME: directory, PI_CODING_AGENT_DIR: join(directory, "agent"), RENDER_REQUESTS: requestFile, RENDER_ANSWERS: answerFile }, timeout: 60_000 },
	);
	assert.equal(run.status, 0, `Pi should start with the render probe: ${run.stderr}`);
	return JSON.parse(readFileSync(answerFile, "utf8"));
}

/** Plain-text rows of saved calls as Pi's own component draws them, each checked to fit its width. */
function rowsOf(calls) {
	return ask(calls.map(({ toolName, args, result, width = 110, expanded = false }) => ({ kind: "rows", toolName, args, text: result?.text, isError: result?.isError, width, expanded }))).map((answer, index) => {
		assert.deepEqual(answer.overflow, [], `call ${index} has rows wider than its pane`);
		return answer.rows;
	});
}

const parse = (requests) => ask(requests.map(([toolName, text, args = {}]) => ({ kind: "parse", toolName, text, args })));

// The approved #14 scene: the three results real Pi 1.6.0 returned to the model, and the rows of the approved images,
// with the table behind the faint rule Gilad picked on Dec 9 (indent B).
const scene = JSON.parse(readFileSync(new URL("./fixtures/stats-scene.json", import.meta.url), "utf8"));
const ruled = ([header, ...rows]) => [header, ...rows.map((row) => `│ ${row}`)];
const APPROVED = Object.fromEntries(Object.entries({
	context_outline: [
		"● Context Outline · 9 entries · ~6.8k est. · meter 5.2k",
		"type       entries  est.   ",
		"result     1        ~3.9k  ",
		"system     1        ~2.7k  1 not editable",
		"user       2        ~94    ",
		"assistant  1        ~30    ",
		"in runs    4        ~89    types not listed",
	],
	context_read: ["● Context Read · 3d8655ee", "range  chars 0–278 of 279", "page   6 lines · whole message"],
	edit_context: [
		"● Edit Context · dry run · 6 entries changed · ~7.2k → ~3.0k est. · ~3.0k uncached once",
		"change        count  alone, est.  ",
		"fold          1      ~3.9k        ",
		"dropThinking  1      ~21          ",
		"auto-fold     2      not given    1 outline and 1 read",
	],
}).map(([toolName, rows]) => [toolName, ruled(rows)]));
const SCENE_CALLS = {
	context_outline: { args: {}, text: scene.outline },
	context_read: { args: { id: "3d8655ee" }, text: scene.read },
	edit_context: { args: scene.editArgs, text: scene.edit },
};

const sceneCall = (toolName, options = {}) => ({ toolName, args: SCENE_CALLS[toolName].args, result: { text: SCENE_CALLS[toolName].text }, ...options });

test("each tool shows exactly the approved rows of the real scene, collapsed and expanded", () => {
	const names = Object.keys(APPROVED);
	const shown = rowsOf(names.flatMap((toolName) => [sceneCall(toolName), sceneCall(toolName, { expanded: true })]));
	names.forEach((toolName, index) => {
		assert.deepEqual(shown[2 * index], APPROVED[toolName], `${toolName} collapsed`);
		assert.deepEqual(shown[2 * index + 1], APPROVED[toolName], `${toolName} expanded`);
	});
});

test("the approved colors: accent label, warning for 2.0k+ sizes, muted names and notes, dim placeholders", () => {
	// Column padding sits inside each color; drop it so the fragments name only the facts.
	const [outline, read, edit] = ask(Object.keys(APPROVED).map((toolName) => ({ kind: "colors", toolName, args: SCENE_CALLS[toolName].args, text: SCENE_CALLS[toolName].text }))).map((rendered) => rendered.replace(/ +([*\]])/g, "$1"));
	const expected = [
		[outline, ["[accent:●][text:*Context Outline*]", "[muted:meter 5.2k]", "[muted:type]", "[warning:*~3.9k*]", "[warning:*~2.7k*]", "[muted:1 not editable]", "[muted:in runs]", "[dim:types not listed]", "[text:~94]"]],
		[read, ["[accent:3d8655ee]", "[muted:range]", "[text:6 lines · whole message]"]],
		[edit, ["[warning:dry run]", "[success:*~7.2k → ~3.0k est.*]", "[muted:~3.0k uncached once]", "[warning:*~3.9k*]", "[text:~21]", "[muted:auto-fold]", "[dim:not given]", "[muted:1 outline and 1 read]"]],
	];
	for (const [rendered, fragments] of expected) for (const fragment of fragments) assert.ok(rendered.includes(fragment), `should contain ${fragment}:\n${rendered}`);
});

test("the table rows sit behind a borderMuted rule under the header's bullet; the header does not", () => {
	const [edit] = ask([{ kind: "colors", toolName: "edit_context", args: SCENE_CALLS.edit_context.args, text: SCENE_CALLS.edit_context.text }]);
	const [header, ...rows] = edit.split("\n");
	assert.ok(header.startsWith("[accent:● ]"), header);
	assert.equal(rows.length, 4);
	for (const row of rows) assert.ok(row.startsWith("[borderMuted:│] "), `a table row must start with the rule: ${row}`);
});

test("an error's colors: the bullet and every line of its text in error, the name in text, a dim separator", () => {
	const text = "Refused: first line\nsecond line";
	const [collapsed, expanded] = ask([false, true].map((expanded) => ({ kind: "colors", toolName: "edit_context", args: {}, text, isError: true, expanded })));
	assert.equal(collapsed, "[error:● ][text:*Edit Context*][dim: · ][error:Refused: first line]");
	assert.equal(expanded, `${collapsed}\n  [error:second line]`);
});

test("a narrow pane clips collapsed rows with an ellipsis and wraps expanded rows, so expanding shows every fact", () => {
	const names = Object.keys(APPROVED);
	const shown = rowsOf(names.flatMap((toolName) => [sceneCall(toolName, { width: 40 }), sceneCall(toolName, { width: 40, expanded: true })]));
	const words = (lines) => lines.join(" ").split(/\s+/).filter((word) => word && word !== "│");
	names.forEach((toolName, index) => {
		const [collapsed, expanded] = [shown[2 * index], shown[2 * index + 1]];
		const approved = APPROVED[toolName];
		assert.deepEqual(collapsed, approved.map((row) => (row.length > 40 ? `${row.slice(0, 39)}…` : row)), `${toolName}: one clipped row per approved row while collapsed`);
		assert.ok(!expanded.some((row) => row.includes("…")), `${toolName}: nothing is clipped when expanded:\n${expanded.join("\n")}`);
		assert.ok(expanded.slice(expanded.findIndex((row) => row.startsWith("│ "))).every((row) => row.startsWith("│ ")), `${toolName}: wrapped table rows stay behind the rule:\n${expanded.join("\n")}`);
		assert.deepEqual(words(expanded), words(approved), `${toolName}: expanded rows keep every word of the approved rows`);
	});
});

test("a running call shows its label until the result arrives, then only the result's rows", () => {
	const shown = rowsOf([
		{ toolName: "context_outline", args: {} },
		{ toolName: "context_read", args: { id: "3d8655ee" } },
		{ toolName: "edit_context", args: {} },
		sceneCall("context_read"),
	]);
	assert.deepEqual(shown, [["● Context Outline"], ["● Context Read"], ["● Edit Context"], APPROVED.context_read]);
});

test("an error or refusal shows the red label and its first line collapsed, every line expanded, at any width", () => {
	const refusal = "Refused: fold 15cb4b84.c9 names no block in context.\nNothing changed. Take a fresh context_outline and plan the edit from it.";
	const oneLine = "Refused: fold 15cb4b84.c9 names no block in context.";
	const call = (text, width, expanded) => ({ toolName: "edit_context", args: { operations: [] }, result: { text, isError: true }, width, expanded });
	const [collapsed, expanded, narrowCollapsed, narrowExpanded, single, singleExpanded] = rowsOf([
		call(refusal, 110, false),
		call(refusal, 110, true),
		call(refusal, 30, false),
		call(refusal, 30, true),
		call(oneLine, 110, false),
		call(oneLine, 110, true),
	]);
	assert.deepEqual(collapsed, ["● Edit Context · Refused: fold 15cb4b84.c9 names no block in context."]);
	assert.deepEqual(expanded, [collapsed[0], "  Nothing changed. Take a fresh context_outline and plan the edit from it."]);
	assert.deepEqual(narrowCollapsed, ["● Edit Context · Refused: fol…"], "collapsed clips the first line to one row");
	const flat = (lines) => lines.join(" ").replace(/\s+/g, " ").trim();
	assert.ok(!narrowExpanded.some((row) => row.includes("…")), `nothing is clipped when expanded:\n${narrowExpanded.join("\n")}`);
	assert.equal(flat(narrowExpanded), flat([`● Edit Context · ${refusal}`]), "expanded shows every word of the refusal");
	assert.deepEqual(single, collapsed, "a one-line error is its collapsed row");
	assert.deepEqual(singleExpanded, collapsed, "a one-line error is not repeated when expanded");
});

test("an expanded error's later lines wrap under their two-space indent, not at the left edge", () => {
	const text = "Refused: two problems.\nNo edits applied, because call 15cb4b84.c9 would lose its result; call 3d8655ee.c0 would lose its result";
	const [rows] = rowsOf([{ toolName: "edit_context", args: { operations: [] }, result: { text, isError: true }, width: 46, expanded: true }]);
	const rest = rows.findIndex((row) => row.startsWith("  No edits"));
	assert.ok(rest > 0 && rows.length - rest > 1, `the second line must wrap at 46 columns:\n${rows.join("\n")}`);
	assert.ok(rows.slice(rest).every((row) => row.startsWith("  ") && row[2] !== " "), `every wrapped row sits under the indent:\n${rows.join("\n")}`);
	assert.equal(rows.slice(rest).join(" ").replace(/\s+/g, " ").trim(), text.split("\n")[1], "no word is lost");
});

test("Pretty Codemode's renderer lookup gets each tool's registered definition, nothing for other tools, and nothing before registration", () => {
	const names = ["context_outline", "context_read", "edit_context", "team_status"];
	const answers = ask(names.map((toolName) => ({ kind: "lookup", toolName })));
	assert.deepEqual(answers, [
		{ registered: true, answered: true, sameDefinition: true, beforeRegistration: null },
		{ registered: true, answered: true, sameDefinition: true, beforeRegistration: null },
		{ registered: true, answered: true, sameDefinition: true, beforeRegistration: null },
		{ registered: false, answered: false, sameDefinition: false, beforeRegistration: null },
	]);
});

test("text the renderer does not recognize is shown as is under the label: the first 10 lines collapsed, all of it expanded", () => {
	const older = [...scene.outline.split("\n"), ...Array.from({ length: 12 }, (_, index) => `- an older outline line ${index}`)].join("\n");
	const lines = older.split("\n");
	const call = { toolName: "context_outline", args: {}, result: { text: older }, width: 400 };
	const [collapsed, expanded] = rowsOf([call, { ...call, expanded: true }]).map((rows) => rows.map((row) => row.trimEnd()));
	assert.equal(collapsed[0], "● Context Outline · not recognized, shown as is");
	assert.deepEqual(collapsed.slice(1, 11), lines.slice(0, 10));
	assert.match(collapsed[11], new RegExp(`^\\.\\.\\. \\(${lines.length - 10} more lines, .* to expand\\)$`));
	assert.equal(collapsed.length, 12);
	assert.deepEqual(expanded, [collapsed[0], ...lines]);
});

// The real scene with {hidden: true}, had the agent folded two entries it no longer needed and one small one.
const HIDDEN_SCENE = scene.outline
	.replace("(~6.8k est.). Context", "(~6.8k est.), 3 removed by edits shown in place (~5.1k est.). Context")
	.replace("- … 3 entries ab1f33a0 → ce866afc, ~84 est.", "- fold 7db9cfb8, 2 entries 6d45ded0 → d51f3824, ~5.0k est. hidden: The deploy's diff.\n  - 6d45ded0 assistant, 11-27 16:30, ~20 est.\n  - d51f3824 result, 11-27 16:30, ~5.0k est.: diff --git\n- … 3 entries ab1f33a0 → ce866afc, ~84 est., and 1 hidden entry e1082ccf, ~60 est.");

test("an outline with hidden folds adds one row for what is not in context", () => {
	assert.notEqual(HIDDEN_SCENE, scene.outline);
	const [rows] = rowsOf([{ toolName: "context_outline", args: { hidden: true }, result: { text: HIDDEN_SCENE } }]);
	assert.deepEqual(rows.map((row) => row.trimEnd()), [
		"● Context Outline · 9 entries · ~6.8k est. · meter 5.2k · 3 removed by edits",
		...APPROVED.context_outline.slice(1).map((row) => row.trimEnd()),
		"│ hidden     3        ~5.1k  not in context",
	]);
});

test("semantic controls: the exact real text is tabulated; a count, range, offset or sentence that does not add up is not", () => {
	const cases = [
		["the real outline", "context_outline", scene.outline, {}, true],
		["the real read", "context_read", scene.read, {}, true],
		["the real receipt", "edit_context", scene.edit, scene.editArgs, true],
		["an outline stored before the small-entry total", "context_outline", scene.outline.replace(/\nSmall entries [^\n]+/, ""), {}, true],
		["a receipt stored before the meter sentence", "edit_context", scene.edit.replace(" Context now: 7.3k tokens by Pi's usage meter.", ""), scene.editArgs, true],
		["an outline whose IDs are not hex, as other writers make them", "context_outline", scene.outline.replaceAll("ab1f33a0", "blk00001"), {}, true],
		["an outline whose previews hold a carriage return and a line separator", "context_outline", scene.outline.replace("Find out why.", "Find\rout\u2028why."), {}, true],
		["an outline whose header count disagrees with its lines", "context_outline", scene.outline.replace("9 entries shown", "10 entries shown")],
		["an outline whose small-entry count disagrees with its runs", "context_outline", scene.outline.replace("4 entries, ~89", "5 entries, ~89")],
		["an outline with hidden folds", "context_outline", HIDDEN_SCENE, {}, true],
		["an outline whose hidden count disagrees with its folds", "context_outline", HIDDEN_SCENE.replace("3 removed by edits", "4 removed by edits")],
		["an outline line of an unknown shape", "context_outline", scene.outline.replace("- … 1 entry 0aff789a, ~5 est.", "- 0aff789a unknown line")],
		["quoted user text outside a user entry", "context_outline", `${scene.outline}\n  | stray quoted line`],
		["a read whose range disagrees with its text", "context_read", scene.read.replace("0–278 of 279", "0–277 of 279")],
		["a read that stops short with no next offset", "context_read", scene.read.replace("0–278 of 279", "0–278 of 300")],
		["a read whose next offset skips characters", "context_read", scene.read.replace("0–278 of 279\n", "0–278 of 300\nNext offset: 280\n")],
		["a receipt with an unknown sentence", "edit_context", scene.edit.replace("Every tool call still has its result.", "Every tool call still has its result. Something new."), scene.editArgs],
		["a receipt with an unknown operation", "edit_context", scene.edit.replace("dropThinking before", "squash before"), scene.editArgs],
	];
	const tables = parse(cases.map(([, toolName, text, args]) => [toolName, text, args]));
	cases.forEach(([name, , , , recognized = false], index) => assert.equal(tables[index] !== null, recognized, `${name} should ${recognized ? "" : "not "}be tabulated`));
	const [moved] = parse([["context_outline", scene.outline.replace("~70 est.: Checkout", "~2.1k est.: Checkout").replace("(~6.8k est.)", "(~8.8k est.)")]]);
	const row = (type) => moved.rows.find((cells) => cells[0].text === type).map((cell) => cell.text);
	assert.deepEqual(row("user"), ["user", "2", "~2.1k", ""], "a size in the text moves its row's size");
	assert.deepEqual(moved.rows.map((cells) => cells[0].text), ["result", "system", "user", "assistant", "in runs"], "rows stay largest first");
	assert.deepEqual(moved.summary.map((cell) => cell.text), ["9 entries", "~8.8k est.", "meter 5.2k"]);
});

// Every scripted scenario, with the prompts its tests give: outlines of every kind, stretches, hidden folds, reads, pages, dry runs, applies, refusals.
const SCENARIOS = [
	["pirate-first-request"], ["outline-then-dry-run"], ["dry-run-then-apply"], ["dry-run-breakdown"], ["drop-thinking"], ["fold-call"],
	["replace-thinking-block"], ["stable-block-ids"], ["fold-then-restore"], ["restore-unedited"], ["auto-fold-outlines"], ["auto-fold-refused-outline"], ["fold-range"],
	["fold-range-splits-exchange"], ["default-outline"], ["small-entry-totals"], ["outline-stretch"], ["outline-stretch-refusals"],
	["system-entry-folds-refused"], ["system-entry-folds-valid"], ["outline-trail"], ["expensive-restore"], ["restore-and-auto-fold-same-entry"],
	["ordered-operations"], ["restore-result-brings-call"], ["orphan-tool-results"], ["context-read-short", "Short request: 🙂 done"],
	["context-read-pages", `Start of paste\n${"🙂".repeat(3000)}\nMIDDLE ${"m".repeat(5000)}\n${"e\u0301".repeat(100)}End of paste`],
	["context-read-folds", "ORIGINAL-REQUEST: read me in pages"],
	["user-outline-gaps", `Start of paste 🙂🙂🙂\n${"H".repeat(1984)}🙂\nMIDDLE\n${"m".repeat(3989)}🙂${"T".repeat(1986)}\nEnd of paste`],
	["automatic-fold-before-system-entry", undefined, { SCRIPTED_MODEL_TOOLS_ON_OUTLINE: "1" }],
	["automatic-folds-of-one-entry-before-system-entry", undefined, { SCRIPTED_MODEL_TOOLS_ON_OUTLINE: "on" }],
];
const LABELS = { context_outline: "Context Outline", context_read: "Context Read", edit_context: "Edit Context" };
const CONTEXT_TOOLS = new Set(Object.keys(LABELS));

test("every result the real tools write across the scripted scenarios is tabulated, and every error shows its first line collapsed and all of it expanded", () => {
	const results = SCENARIOS.flatMap(([script, prompt = "ORIGINAL-REQUEST: anything", environment = {}]) => {
		const { entries } = runAgent(script, prompt, environment);
		const calls = new Map(entries.flatMap((entry) => (entry.message?.role === "assistant" ? entry.message.content.filter((block) => block.type === "toolCall").map((block) => [block.id, block]) : [])));
		return entries
			.filter((entry) => entry.message?.role === "toolResult" && CONTEXT_TOOLS.has(entry.message.toolName))
			.map(({ message }) => ({ script, toolName: message.toolName, args: calls.get(message.toolCallId).arguments, result: { text: message.content.map((block) => block.text ?? "").join(""), isError: message.isError } }));
	});
	const shown = rowsOf(results);
	const expanded = rowsOf(results.map((result) => ({ ...result, expanded: true })));
	const tables = parse(results.map(({ toolName, result, args }) => [toolName, result.text, args]));
	const seen = { context_outline: 0, context_read: 0, edit_context: 0, errors: 0, hidden: 0, stretches: 0, applies: 0, pages: 0, autoFolds: 0 };
	results.forEach(({ script, toolName, args, result }, index) => {
		if (result.isError) {
			seen.errors += 1;
			const flat = (text) => text.replace(/\s+/g, " ").trim();
			const label = `● ${LABELS[toolName]} · `;
			assert.equal(shown[index].length, 1, `${script}: the collapsed error is one row`);
			assert.ok(`${label}${result.text.split("\n")[0]}`.startsWith(shown[index][0].replace(/…$/, "")), `${script}: the collapsed row is the label and the error's first line: ${shown[index][0]}`);
			assert.equal(flat(expanded[index].join(" ")), flat(`${label}${result.text}`), `${script}: the expanded error is shown whole`);
			return;
		}
		seen[toolName] += 1;
		assert.notEqual(tables[index], null, `${script}: ${toolName} ${JSON.stringify(args)} should be tabulated:\n${result.text}`);
		assert.ok(!shown[index][0].includes("not recognized"), `${script}: ${shown[index][0]}`);
		seen.hidden += args.hidden ? 1 : 0;
		seen.stretches += args.from ? 1 : 0;
		seen.applies += args.apply ? 1 : 0;
		seen.pages += /\nNext offset: /.test(result.text) ? 1 : 0;
		seen.autoFolds += / Also folds /.test(result.text) ? 1 : 0;
	});
	for (const [kind, count] of Object.entries(seen)) assert.ok(count > 0, `the scenarios should include ${kind}: ${JSON.stringify(seen)}`);
});
