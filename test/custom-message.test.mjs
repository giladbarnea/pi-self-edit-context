// A custom message, such as a teammate's or a reminder's, is edited like any other entry. Through 0.1.5, removing one crashed
// edit_context, because the code looked for a tool call ID on an entry that has no message (issue 24).
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runAgent } from "./fixtures/run-agent.mjs";

const textOf = message => typeof message.content === "string" ? message.content : message.content.map(block => block.text ?? "").join("");

/** A stored session of user, custom message, assistant; each edit opens it in a new Pi process. */
function sessionWithNotice() {
  const directory = mkdtempSync(join(tmpdir(), "self-edit-custom-message-"));
  const manager = SessionManager.create(directory, directory);
  const ask = manager.appendMessage({ role: "user", content: "ORIGINAL-ASK", timestamp: 1 });
  const notice = manager.appendCustomMessageEntry("teammate-message", "ORIGINAL-NOTICE", true, { sender: "main" });
  manager.appendMessage(fauxAssistantMessage("ORIGINAL-ANSWER"));
  const session = manager.getSessionFile();
  const symbols = join(directory, "symbols.json");
  writeFileSync(symbols, JSON.stringify({ U: ask }));
  const original = manager.buildSessionProjection().entries;
  /** Apply the operations and return the texts of the very next request. */
  const edit = operations => {
    const run = runAgent("plan", "Continue", { SCRIPTED_MODEL_SYMBOLS: symbols, SCRIPTED_MODEL_PLAN: JSON.stringify([{ ops: operations }]) }, { session });
    const report = run.contextAfterEdit.findLast(message => message.role === "toolResult");
    assert.match(textOf(report), /^Applied/, `the edit should apply: ${textOf(report)}`);
    return { texts: run.contextAfterEdit.map(textOf), entries: run.entries };
  };
  const assertRestored = () => {
    const current = SessionManager.open(session).buildSessionProjection().entries;
    for (const entry of original) assert.deepEqual(current.find(({ sourceEntry }) => sourceEntry.id === entry.sourceEntry.id), entry, "every entry must return exactly as stored");
  };
  return { ask, notice, edit, assertRestored };
}

test("removing a custom message takes only it out of the next request, and restore brings it back after a reload", () => {
  const { notice, edit, assertRestored } = sessionWithNotice();
  const removed = edit([{ id: notice, replacement: null }]);
  assert.ok(!removed.texts.includes("ORIGINAL-NOTICE"), `the notice still reached the model: ${removed.texts}`);
  assert.deepEqual(removed.texts.slice(0, 2), ["ORIGINAL-ASK", "ORIGINAL-ANSWER"], "its neighbors must stay");
  const restored = edit([{ restore: notice }]);
  assert.deepEqual(restored.texts.slice(0, 3), ["ORIGINAL-ASK", "ORIGINAL-NOTICE", "ORIGINAL-ANSWER"]);
  assertRestored();
});

test("a range that holds a custom message folds it, and restoreRange brings it back after a reload", () => {
  const { ask, notice, edit, assertRestored } = sessionWithNotice();
  const folded = edit([{ foldRange: { from: ask, to: notice, note: "INDEX", summary: "TAKEAWAY" } }]);
  assert.deepEqual(folded.texts.slice(0, 2), ["TAKEAWAY", "ORIGINAL-ANSWER"]);
  const fold = folded.entries.find(entry => entry.customType === "self-edit-context.range" && entry.data.note === "INDEX");
  const restored = edit([{ restoreRange: fold.id }]);
  assert.deepEqual(restored.texts.slice(0, 3), ["ORIGINAL-ASK", "ORIGINAL-NOTICE", "ORIGINAL-ANSWER"]);
  assertRestored();
});
