// context_outline({hidden: true}): what edits removed, outlined in its place.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runAgent } from "./fixtures/run-agent.mjs";

const textOf = (message) => message.content.map((block) => block.text ?? "").join("");

const STEPS = "Then the steps, one by one. ".repeat(12);

/**
 * A stored session with each kind of removal: a large fold with a long note of several lines, a fold of one large call whose entry stays for its text,
 * two entries removed with no fold on record, and a small fold of entries that an older fold also held.
 */
function foldedSession() {
	const directory = mkdtempSync(join(tmpdir(), "self-edit-hidden-"));
	const manager = SessionManager.create(directory, directory);
	const user = (text) => manager.appendMessage({ role: "user", content: text, timestamp: 1 });
	const exchange = (args, output, ...before) => {
		const call = fauxToolCall("read", args);
		const entry = manager.appendMessage(fauxAssistantMessage([...before, call]));
		const result = manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: "read", content: [{ type: "text", text: output }], isError: false, timestamp: 1 });
		return [entry, result];
	};
	const remove = (...ids) => ids.forEach((id) => manager.appendContextEdit(id, null));
	const fold = (members, note, block) => manager.appendCustomEntry("self-edit-context.range", { from: members[0], to: members.at(-1), members, note, ...(block ? { block } : {}) });

	const ids = { question: user("Why is the export slow?") };
	ids.log = exchange({ path: "export.log" }, `02:00 export started\n${"x".repeat(12_000)}`);
	ids.write = exchange({ path: "export.py", content: "y".repeat(16_000) }, "Written.", fauxText("I will batch the queries."));
	ids.loose = exchange({ path: "loose" }, "LOOSE");
	ids.thanks = user("Good. Keep the CSV format.");
	ids.tests = exchange({ path: "tests" }, "42 passed");
	remove(...ids.log);
	ids.logFold = fold(ids.log, `Read the log.\n\n${STEPS}\nRestore when the export is slow.`);
	manager.appendContextEdit(ids.write[0], { content: [fauxText("I will batch the queries.")] });
	remove(ids.write[1]);
	ids.writeFold = fold(ids.write, "Wrote export.py.", `${ids.write[0]}.c0`);
	remove(...ids.loose);
	fold(ids.tests, "OLDER");
	remove(...ids.tests);
	ids.testsFold = fold(ids.tests, "Tests.");
	return { ids, session: manager.getSessionFile() };
}

function outlines(session, ...calls) {
	const { contextAfterEdit } = runAgent("outlines", "Outline it", { SCRIPTED_MODEL_OUTLINES: JSON.stringify(calls) }, { session });
	return contextAfterEdit.filter((message) => message.toolName === "context_outline").map((message) => {
		assert.equal(message.isError, false, textOf(message));
		const [header, ...lines] = textOf(message).split("\n");
		return { header, lines };
	});
}

/** The lines of the stored session: from its first user message up to the system entry the run that asked for the outline adds. */
const between = ({ lines }, ids) => {
	const stored = lines.slice(lines.findIndex((line) => line.startsWith(`- ${ids.question} `)));
	return stored.slice(0, stored.findIndex((line) => / system, /.test(line)));
};
const matchLines = (lines, patterns) => {
	assert.equal(lines.length, patterns.length, lines.join("\n"));
	patterns.forEach((pattern, index) => assert.match(lines[index], new RegExp(`^${pattern}$`), `line ${index + 1} of:\n${lines.join("\n")}`));
};
const TIME = "\\d\\d-\\d\\d \\d\\d:\\d\\d";

test("hidden shows each large fold where it was, with its ID, size and note, and counts small ones in the runs", () => {
	const { ids, session } = foldedSession();
	const [shown, plain] = outlines(session, { hidden: true }, {});
	const [question, thanks] = [`- ${ids.question} user, .*`, `- ${ids.thanks} user, .*`];
	matchLines(between(shown, ids), [
		question,
		`- fold ${ids.logFold}, 2 entries ${ids.log[0]} → ${ids.log[1]}, ~3\\.0k est\\. hidden: (?=.{200}$)Read the log\\. Then .*\\[…\\].* Restore when the export is slow\\.`,
		`- … 1 entry ${ids.write[0]}, ~7 est\\.`,
		// The call's own arguments are what is large here; its entry stays for its text.
		`- fold ${ids.writeFold}, 1 entry ${ids.write[1]}, ~4\\.0k est\\. hidden: Wrote export\\.py\\.`,
		`- … 2 hidden entries ${ids.loose[0]} → ${ids.loose[1]}, ~\\d+ est\\.`,
		thanks,
		`- … 2 hidden entries ${ids.tests[0]} → ${ids.tests[1]}, ~\\d+ est\\.`,
	]);
	matchLines(between(plain, ids), [question, `- … 1 entry ${ids.write[0]}, ~7 est\\.`, thanks]);
	assert.match(shown.header, /^\d+ entries shown \(~[\d.]+k? est\.\), 7 removed by edits shown in place \(~7\.\dk est\.\)\. Context: /);
	assert.match(plain.header, /^\d+ entries shown \(~[\d.]+k? est\.\), 7 removed by edits \(show them with \{"hidden": true\}\)\. Context: /);
	assert.equal(shown.header.split(" est.")[0], plain.header.split(" est.")[0], "what is in context must count the same");
	assert.equal(shown.lines[0], plain.lines[0], "the small-entry total is about what is in context");
});

test("a fold's bounds with minTokens 0 open that fold alone, with its whole note, and a run's bounds open what it collapsed", () => {
	const { ids, session } = foldedSession();
	const open = ([from, to]) => ({ hidden: true, minTokens: 0, from, to });
	const [log, loose, tests] = outlines(session, open(ids.log), open(ids.loose), open(ids.tests));
	matchLines(log.lines, [
		`- fold ${ids.logFold}, 2 entries ${ids.log[0]} → ${ids.log[1]}, ~3\\.0k est\\. hidden: Read the log\\. ${STEPS}Restore when the export is slow\\.`,
		`  - ${ids.log[0]} assistant, ${TIME}, ~\\d+ est\\.`,
		`  - ${ids.log[1]} result, ${TIME}, ~3\\.0k est\\.: 02:00 export started`,
	]);
	assert.match(log.header, new RegExp(`^0 entries shown \\(~0 est\\.\\), from ${ids.log[0]} to ${ids.log[1]}, of \\d+ in context \\(~[\\d.]+k? est\\.\\), 2 removed by edits shown in place \\(~3\\.0k est\\.\\)\\. Context: `));
	matchLines(loose.lines, ids.loose.flatMap((id, index) => [
		`- no fold, 1 entry ${id}, ~\\d+ est\\. hidden`,
		`  - ${id} ${["assistant", "result"][index]}, ${TIME}, ~\\d+ est\\.${["", ": LOOSE"][index]}`,
	]));
	// Both folds hold these entries; the latest is the one that hides them.
	assert.match(tests.lines[0], new RegExp(`^- fold ${ids.testsFold}, 2 entries ${ids.tests[0]} → ${ids.tests[1]}, ~\\d+ est\\. hidden: Tests\\.$`));
	assert.equal(tests.lines.length, 3, tests.lines.join("\n"));
});

test("with nothing removed, hidden says so and changes nothing else", () => {
	const { contextAfterEdit } = runAgent("outlines", "Outline it", { SCRIPTED_MODEL_OUTLINES: JSON.stringify([{ hidden: true }, {}]) });
	const [shown, plain] = contextAfterEdit.filter((message) => message.role === "toolResult").map(textOf);
	assert.match(shown, /^\d+ entries shown \(~[\d.]+k? est\.\), 0 removed by edits shown in place \(~0 est\.\)\. Context: /);
	assert.equal(shown.replace(", 0 removed by edits shown in place (~0 est.)", ""), plain);
});
