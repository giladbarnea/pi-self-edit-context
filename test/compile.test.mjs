// compile.ts runs in plain Node, names every implied effect, refuses a target an earlier operation removed, and can edit a stopped session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { compileOperations } from "../compile.ts";

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const assistant = (content) => ({ role: "assistant", content, api: "anthropic-messages", provider: "anthropic", model: "m", usage, stopReason: "toolUse", timestamp: Date.now() });

/** user, assistant with one call, its result, a custom message, a user message, then the latest assistant message. */
function scene() {
	const session = SessionManager.inMemory("/tmp");
	const ids = {
		ask: session.appendMessage({ role: "user", content: "ask", timestamp: Date.now() }),
		call: session.appendMessage(assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } }])),
	};
	ids.result = session.appendMessage({ role: "toolResult", toolCallId: "call-1", toolName: "read", content: [{ type: "text", text: "payload" }], isError: false, timestamp: Date.now() });
	ids.notice = session.appendCustomMessageEntry("notice", "a notice", true);
	ids.next = session.appendMessage({ role: "user", content: "next", timestamp: Date.now() });
	ids.latest = session.appendMessage(assistant([{ type: "text", text: "done" }]));
	return { session, projection: session.buildSessionProjection(), ids };
}

test("a fold names the result it removes with its call", () => {
	const { projection, ids } = scene();
	const effects = [];
	compileOperations(projection, [{ fold: `${ids.call}.c0`, note: "read a" }], { effects });
	assert.deepEqual(effects, [`fold ${ids.call}.c0: also removes entry ${ids.call}`, `fold ${ids.call}.c0: also removes its result ${ids.result}`]);
});

test("an operation whose target an earlier one removed is refused with both named, not skipped", () => {
	const { projection, ids } = scene();
	assert.throws(
		() => compileOperations(projection, [{ fold: `${ids.call}.c0`, note: "read a" }, { id: ids.result, replacement: "trimmed" }]),
		new RegExp(`^Error: Operation 2 \\(replace ${ids.result}\\): ${ids.result} was removed by operation 1 of this batch \\(fold ${ids.call}\\.c0\\)`),
	);
});

test("removing a custom message leaves a fit-time record, not a model-visible placeholder", () => {
	const { projection, ids } = scene();
	const effects = [];
	const drafts = compileOperations(projection, [{ id: ids.notice, replacement: null }], { effects });
	assert.equal(drafts.find((draft) => draft.targetId === ids.notice).replacement, null);
	assert.deepEqual(drafts.at(-1).data.members, [ids.notice]);
});

test("a range keeps its note outside the runtime window and lists every affected entry", () => {
	const { projection, ids } = scene();
	const effects = [];
	const drafts = compileOperations(projection, [{ foldRange: { from: ids.call, to: ids.next, note: "bout" } }], { effects });
	assert(drafts.slice(0, -1).every(edit => edit.replacement === null));
	assert.deepEqual(drafts.at(-1).data.members, [ids.call, ids.result, ids.notice, ids.next]);
	assert.equal(drafts.at(-1).data.note, "bout");
	for (const id of drafts.at(-1).data.members) assert.ok(effects[0].includes(id));
});

test("a summary needs two visible editable members", () => {
	const { projection, ids } = scene();
	assert.throws(() => compileOperations(projection, [{ foldRange: { from: ids.next, to: ids.next, note: "index", summary: "takeaway" } }]), /replace/i);
	const drafts = compileOperations(projection, [{ foldRange: { from: ids.notice, to: ids.next, note: "index", summary: "takeaway" } }]);
	assert.equal(drafts[0].replacement.content, "takeaway");
	assert.equal(drafts[1].replacement, null);
	assert.equal(drafts.at(-1).data.note, "index");
});

test("a call argument edit preserves its address, siblings and pairing", () => {
	const { projection, ids } = scene();
	const entry = projection.entries.find(e => e.sourceEntry.id === ids.call);
	const sibling = { type: "text", text: "sibling" };
	entry.sourceEntry.message.content.unshift(sibling);
	const operation = { id: ids.call + ".c0", replacement: { arguments: { path: "b" } } };
	const drafts = compileOperations(projection, [operation]);
	assert.deepEqual(drafts[0].replacement.content, [sibling, { ...entry.sourceEntry.message.content[1], arguments: { path: "b" } }]);
	const folded = compileOperations(projection, [operation, { fold: operation.id, note: "private" }]);
	assert.deepEqual(folded[0].replacement.content, [sibling]);
	assert.equal(folded[1].replacement, null);
	assert.equal(folded.at(-1).data.note, "private");
	assert.throws(() => compileOperations(projection, [{ id: ids.next, replacement: operation.replacement }]), /tool call/);
});

test("a range summary cannot disappear into a failed assistant attempt", () => {
	const { projection, ids } = scene();
	projection.entries.find(e => e.sourceEntry.id === ids.call).sourceEntry.message.stopReason = "aborted";
	const drafts = compileOperations(projection, [{ foldRange: { from: ids.call, to: ids.next, note: "index", summary: "kept" } }]);
	assert.equal(drafts.find(edit => edit.targetId === ids.notice).replacement?.content, "kept");
});

test("a reused call ID cannot silently reassign the second result to the first call", async () => {
	const { validateProjection } = await import("../compile.ts");
	const manager = SessionManager.inMemory("/tmp");
	manager.appendMessage({ role: "user", content: "ask", timestamp: 1 });
	const call = assistant([{ type: "toolCall", id: "same", name: "read", arguments: {} }]);
	const result = { role: "toolResult", toolCallId: "same", toolName: "read", content: [{ type: "text", text: "out" }], isError: false, timestamp: 2 };
	manager.appendMessage(call);
	const firstResult = manager.appendMessage(result);
	const secondCall = manager.appendMessage(structuredClone(call));
	manager.appendMessage(structuredClone(result));
	const before = manager.buildSessionProjection();
	manager.appendContextEdit(firstResult, null);
	manager.appendContextEdit(secondCall, null);
	assert.throws(() => validateProjection(before, manager.buildSessionProjection()), /different call/);
});

test("ambiguous or malformed operation objects never bypass checks in a plain script", () => {
	const { projection, ids } = scene();
	for (const bad of [
		{ id: ids.call + ".c0", replacement: { type: "thinking" } },
		{ id: ids.notice, replacement: null, foldRange: { from: ids.notice, to: ids.next, note: "n" } },
		{ fold: ids.call + ".c0" },
		{ foldRange: { from: ids.notice, to: ids.next, note: "n", summary: 0 } },
		{ dropThinking: { before: ids.next, except: ["ghost.t0"] } },
		null,
	]) assert.throws(() => compileOperations(projection, [bad]), /Operation 1/);
});

test("restoreRange addresses the stored fold, not its first entry or hidden gaps", () => {
	const { session, ids } = scene();
	session.appendContextEdit(ids.notice, null);
	const fold = [{ foldRange: { from: ids.call, to: ids.next, note: "index", summary: "takeaway" } }];
	let foldId;
	for (const draft of compileOperations(session.buildSessionProjection(), fold)) {
		if (draft.type === "custom") foldId = session.appendCustomEntry(draft.customType, draft.data);
		else session.appendContextEdit(draft.targetId, draft.replacement);
	}
	const restored = compileOperations(session.buildSessionProjection(), [{ restore: ids.call }]);
	assert.deepEqual(restored.map(edit => edit.targetId), [ids.call, ids.result]);
	for (const edit of restored) session.appendContextEdit(edit.targetId, edit.replacement);
	const restoredRange = compileOperations(session.buildSessionProjection(), [{ restoreRange: foldId }]);
	assert.deepEqual(restoredRange.map(edit => edit.targetId), [ids.next]);
});

test("removing the final block removes its entry, with an effect and fit-time record", () => {
	const { projection, ids } = scene();
	const effects = [];
	const drafts = compileOperations(projection, [{ id: ids.notice + ".x0", replacement: null }], { effects });
	assert.equal(drafts[0].replacement, null);
	assert.deepEqual(drafts.at(-1).data.members, [ids.notice]);
	assert.match(effects[0], new RegExp("removes entry " + ids.notice));
});

test("the latest assistant message is protected while running and editable in a stopped session", () => {
	const { projection, ids } = scene();
	assert.throws(() => compileOperations(projection, [{ id: ids.latest, replacement: "x" }]), /whose call is still running/);
	assert.equal(compileOperations(projection, [{ id: ids.latest, replacement: "x" }], { latestIsRunning: false }).length, 1);
});
