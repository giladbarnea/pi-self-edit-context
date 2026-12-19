// The edit_context operation compiler: operations in, context edits out. It has no runtime imports, so the
// extension and plain Node scripts (such as jsonl-toolkit's Pi library) compile operations with the same code.
import type { ContextEditableContent, ContextEditEntry, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";

export type ContextEdit = { type: "context_edit"; targetId: string; replacement: ContextEditEntry["replacement"] };

/** Only the curator sees this record. Its session entry ID identifies the fold after reload. */
export type Range = { from: string; to: string; members: string[]; note: string; block?: string };

/** What an edit_context batch hands Pi at the turn boundary: context edits, then a custom entry for each new range. */
export type Draft = ContextEdit | { type: "custom"; customType: typeof RANGE_ENTRY; data: Range };

export type ProjectedEntry = SessionProjection["entries"][number];

export type Block = any;
/** An entry's content in the working copy; null when the entry is out of context. */
export type Content = Block[] | string | null;
/**
 * effects collects what each operation does beyond its own target, such as the result a fold removes with its call.
 * latestIsRunning protects the latest assistant message, whose call is still running when an agent edits its own context;
 * pass false to edit a stopped session.
 */
export type CompileOptions = { effects?: string[]; latestIsRunning?: boolean };

export type Operation =
	| { id: string; replacement: string | null | { arguments: Record<string, unknown> } }
	| { fold: string; note: string }
	| { dropThinking: { before: string; except?: string[] } }
	| { restore: string }
	| { restoreRange: string }
	| { foldRange: { from: string; to: string; note: string; summary?: string } };

export const BLOCK_KIND_LETTERS: Record<string, string> = { thinking: "t", text: "x", toolCall: "c" };

export const RANGE_ENTRY = "self-edit-context.range";

export function isEditable(entry: SessionEntry): boolean {
	return entry.type === "custom_message" || (entry.type === "message" && ["user", "assistant", "toolResult"].includes(entry.message.role));
}

export function visibleEntries(projection: SessionProjection): ProjectedEntry[] {
	return projection.entries.filter(({ messages }) => messages.length > 0);
}

/** Number each kind within an entry: t for thinking, x for text, c for calls. @example positionalBlockIds("e1", [{ type: "thinking" }, { type: "toolCall" }, { type: "toolCall" }]) === ["e1.t0", "e1.c0", "e1.c1"] */
export function positionalBlockIds(entryId: string, content: Block[]): string[] {
	const counts = new Map<string, number>();
	return content.map((block) => {
		const letter = BLOCK_KIND_LETTERS[block.type] ?? "b";
		const index = counts.get(letter) ?? 0;
		counts.set(letter, index + 1);
		return `${entryId}.${letter}${index}`;
	});
}

/** The entry's content as stored in the session file, before any edit. */
export function originalContent(entry: SessionEntry): unknown {
	return entry.type === "message" ? entry.message.content : (entry as { content: unknown }).content;
}

/** @example asBlocks("hi") === [{ type: "text", text: "hi" }] */
export function asBlocks(content: unknown): Block[] {
	return typeof content === "string" ? [{ type: "text", text: content }] : (content as Block[]);
}

/**
 * Block IDs that survive edits: each current block keeps the ID of the original block it is a byte-for-byte copy of,
 * and text an edit inserted is a note, numbered n0, n1, … @example
 * stableBlockIds("e1", [{ type: "toolCall", id: "a" }, { type: "toolCall", id: "b" }], [{ type: "text", text: "note" }, { type: "toolCall", id: "b" }]) === ["e1.n0", "e1.c1"]
 */
export function stableBlockIds(entryId: string, original: Block[], current: Block[]): string[] {
	const originalIds = positionalBlockIds(entryId, original);
	// Call arguments can change, but the call's identity cannot.
	const keyOf = (block: Block): string => block.type === "toolCall" ? "call:" + block.id : JSON.stringify(block);
	const originalKeys = original.map(keyOf);
	const used = new Set<number>();
	let notes = 0;
	return current.map((block) => {
		const key = keyOf(block);
		const index = originalKeys.findIndex((candidate, position) => !used.has(position) && candidate === key);
		if (index < 0) return `${entryId}.n${notes++}`;
		used.add(index);
		return originalIds[index];
	});
}

/** The range record is independent of whether any member has already been restored. */
export function rangesOf(base: SessionProjection): Map<string, Range> {
	const ranges = new Map<string, Range>();
	const positions = new Map(base.entries.map(({ sourceEntry }, index) => [sourceEntry.id, index]));
	for (const { sourceEntry } of base.entries) {
		if (sourceEntry.type !== "custom" || sourceEntry.customType !== RANGE_ENTRY) continue;
		const range = sourceEntry.data as Range;
		const first = positions.get(range.from);
		const last = positions.get(range.to);
		if (first === undefined || last === undefined) continue;
		// Old folds recorded bounds and a holder, not membership or a separate note.
		const members = range.members ?? base.entries.slice(first, last + 1).filter(entry => isEditable(entry.sourceEntry)).map(entry => entry.sourceEntry.id);
		if (members.every(id => positions.has(id))) ranges.set(sourceEntry.id, { ...range, members });
	}
	return ranges;
}

type Replayed = { entry: ProjectedEntry; message: ProjectedEntry["messages"][number] };

/**
 * Pi sends each later system entry directly before the next assistant message, and Anthropic rejects a system message right
 * after an assistant message. So two assistant messages with a system entry between them need a user message or tool result between them too.
 */
export function systemOrderProblems(replayed: Replayed[]): { system: string; before: string; after: string }[] {
	const problems: { system: string; before: string; after: string }[] = [];
	let previousAssistant: ProjectedEntry | undefined;
	let heldSystem: ProjectedEntry | undefined;
	let userSince = false;
	for (const { entry, message } of replayed) {
		if (message.role === "system") heldSystem ??= entry;
		else if (message.role !== "assistant") userSince = true;
		else {
			if (previousAssistant && heldSystem && !userSince) {
				const [system, before, after] = [heldSystem, previousAssistant, entry].map(({ sourceEntry }) => sourceEntry.id);
				problems.push({ system, before, after });
			}
			[previousAssistant, heldSystem, userSince] = [entry, undefined, false];
		}
	}
	return problems;
}

/** The messages Pi replays, with their entries: Pi does not replay failed or aborted assistant attempts. */
export function replayedOf(projection: SessionProjection): Replayed[] {
	return projection.entries.flatMap((entry) =>
		entry.messages
			.filter(message => sent(entry) && !(message.role === "bashExecution" && message.excludeFromContext))
			.map((message) => ({ entry, message })),
	);
}


export function blockIdsOf(entry: ProjectedEntry): string[] {
	return stableBlockIds(entry.sourceEntry.id, asBlocks(originalContent(entry.sourceEntry)), asBlocks(entry.messages.at(-1)!.content));
}

function sent(entry: ProjectedEntry): boolean {
	const source = entry.sourceEntry;
	return !(source.type === "message" && source.message.role === "assistant" && ["error", "aborted"].includes(source.message.stopReason));
}

/** Pair by occurrence, not just call ID. A fork may reuse a parent's unanswered call ID in a later turn. */
function partnersOf(entries: ProjectedEntry[], original = false) {
	const results = new Map<string, ProjectedEntry>();
	const calls = new Map<string, string>();
	const unanswered = new Set<string>();
	const orphans = new Set<string>();
	const pending = new Map<string, string[]>();
	for (const entry of entries) {
		const source = entry.sourceEntry;
		if (!sent(entry)) continue;
		const message = original && source.type === "message" ? source.message : entry.messages.at(-1);
		if (!message || message.role === "system" || (message.role === "bashExecution" && message.excludeFromContext)) continue;
		if (message.role !== "toolResult") pending.clear();
		if (message.role === "assistant") {
			const ids = original ? positionalBlockIds(source.id, message.content) : blockIdsOf(entry);
			message.content.forEach((block, index) => {
				if (block.type !== "toolCall") return;
				unanswered.add(ids[index]);
				pending.set(block.id, [...(pending.get(block.id) ?? []), ids[index]]);
			});
		}
		if (message.role !== "toolResult") continue;
		const call = pending.get(message.toolCallId)?.shift();
		if (!call) {
			orphans.add(source.id);
			continue;
		}
		results.set(call, entry);
		calls.set(source.id, call);
		unanswered.delete(call);
	}
	return { results, calls, unanswered, orphans };
}

export function pairResults(entries: ProjectedEntry[]): Map<Block, ProjectedEntry> {
	const { results } = partnersOf(entries);
	const pairs = new Map<Block, ProjectedEntry>();
	for (const entry of entries) {
		const message = entry.messages.at(-1);
		if (message?.role !== "assistant") continue;
		const ids = blockIdsOf(entry);
		message.content.forEach((block, index) => {
			const result = results.get(ids[index]);
			if (result) pairs.set(block, result);
		});
	}
	return pairs;
}

/** Check only the final projection. Live forks may inherit an unanswered call, but never lose a paired result. */
export function validateProjection(base: SessionProjection, edited: SessionProjection, latestIsRunning = false, fork = false): boolean {
	const replayed = replayedOf(edited);
	const problems = systemOrderProblems(replayed).map(({ system, before, after }) =>
		`system entry ${system} would directly follow assistant message ${before}, which Anthropic rejects; keep a user message or tool result between ${before} and ${after}`);
	const first = replayed.find(({message}) => message.role !== "system");
	if (first && ["assistant", "toolResult"].includes(first.message.role)) {
		problems.push(`the context would start with ${first.entry.sourceEntry.id}, a ${first.message.role} message, instead of a user message`);
	}
	const before = partnersOf(base.entries);
	const after = partnersOf(edited.entries);
	const original = partnersOf(base.entries, true);
	const running = latestIsRunning ? replayedOf(base).findLast(({message}) => message.role === "assistant")?.entry : undefined;
	let inherited = false;
	for (const id of after.orphans) problems.push(`result ${id} would lose its call`);
	for (const [result, call] of after.calls) {
		const previous = before.calls.get(result) ?? original.calls.get(result);
		if (previous && previous !== call) problems.push(`result ${result} would answer a different call (${call}, not ${previous})`);
	}
	for (const id of after.unanswered) {
		if (running && id.startsWith(running.sourceEntry.id + ".")) continue;
		if (latestIsRunning && fork && !before.results.has(id) && (before.unanswered.has(id) || original.unanswered.has(id))) inherited = true;
		else problems.push(`call ${id} would lose its result`);
	}
	if (problems.length) throw new Error(`No edits applied, because ${problems.join("; ")}`);
	return inherited;
}

/** Scripts bypass the live tool's schema validation. Reject extra fields, including a second operation. */
function validOperation(operation: Operation): boolean {
	const object = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
	const text = (value: unknown) => typeof value === "string";
	const keys = (value: object, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
	if (!object(operation)) return false;
	if ("id" in operation) {
		const replacement = operation.replacement;
		return keys(operation, ["id", "replacement"]) && text(operation.id) && (replacement === null || text(replacement) ||
			(object(replacement) && typeof replacement === "object" && keys(replacement, ["arguments"]) && object(replacement.arguments)));
	}
	if ("fold" in operation) return keys(operation, ["fold", "note"]) && text(operation.fold) && text(operation.note);
	if (Object.keys(operation).length !== 1) return false;
	if ("restore" in operation) return text(operation.restore);
	if ("restoreRange" in operation) return text(operation.restoreRange);
	if ("foldRange" in operation && object(operation.foldRange)) {
		const { from, to, note, summary } = operation.foldRange;
		return keys(operation.foldRange, ["from", "to", "note", "summary"]) && [from, to, note].every(text) && (summary === undefined || text(summary));
	}
	if ("dropThinking" in operation && object(operation.dropThinking)) {
		const { before, except } = operation.dropThinking;
		return keys(operation.dropThinking, ["before", "except"]) && text(before) && (except === undefined || (Array.isArray(except) && except.every(text)));
	}
	return false;
}

/** Apply operations in order. Only final values and fit-time metadata become native records. */
export function compileOperations(base: SessionProjection, operations: Operation[], { effects = [], latestIsRunning = true }: CompileOptions = {}): Draft[] {
	if (!Array.isArray(operations) || operations.length === 0) throw new Error("Expected a non-empty array of operations");
	const byId = new Map(base.entries.map((entry) => [entry.sourceEntry.id, entry]));
	const latestAssistant = latestIsRunning ? visibleEntries(base).findLast((entry) => entry.messages.at(-1)!.role === "assistant") : undefined;
	const currentOf = (entry: ProjectedEntry): Content => (entry.messages.length > 0 ? (entry.messages.at(-1)!.content as Block[] | string) : null);
	const working = new Map<string, Content>();
	const contentOf = (entry: ProjectedEntry): Content => (working.has(entry.sourceEntry.id) ? working.get(entry.sourceEntry.id)! : currentOf(entry));
	const removedBy = new Map<string, number>();
	let current = 0;
	const set = (entry: ProjectedEntry, content: Content): void => {
		if (content === null && contentOf(entry) !== null) removedBy.set(entry.sourceEntry.id, current);
		working.set(entry.sourceEntry.id, content);
	};
	const roleOf = (entry: ProjectedEntry): string => (entry.sourceEntry.type === "message" ? entry.sourceEntry.message.role : "custom");
	const asText = (entry: ProjectedEntry, text: string): Content => (roleOf(entry) === "assistant" ? [{ type: "text", text }] : text);

	const editable = (id: string): ProjectedEntry => {
		const entry = byId.get(id);
		if (!entry || !isEditable(entry.sourceEntry)) throw new Error(`${id} is not an editable entry in this session's context`);
		if (entry === latestAssistant) throw new Error(`${id} is your current message, whose call is still running; it cannot be edited`);
		return entry;
	};
	const present = (id: string): ProjectedEntry => {
		const entry = editable(id);
		if (contentOf(entry) === null && removedBy.has(id)) throw new Error(`${id} was removed by operation ${removedBy.get(id)! + 1} of this batch (${operationLabel(operations[removedBy.get(id)!])}); reorder the operations or drop one of them`);
		if (contentOf(entry) === null) throw new Error(`${id} is not in your current context; use an ID from context_outline`);
		return entry;
	};
	const blocksOf = (entry: ProjectedEntry): Block[] => asBlocks(contentOf(entry));
	const resolveBlock = (blockId: string): { entry: ProjectedEntry; blocks: Block[]; index: number } => {
		const entry = present(blockId.split(".")[0]);
		const blocks = blocksOf(entry);
		const index = stableBlockIds(entry.sourceEntry.id, asBlocks(originalContent(entry.sourceEntry)), blocks).indexOf(blockId);
		if (index < 0) throw new Error(`${blockId} is not a block of ${entry.sourceEntry.id}; use a block ID from context_outline`);
		return { entry, blocks, index };
	};
	const position = new Map(base.entries.map((entry, index) => [entry, index]));
	const ranges = rangesOf(base);
	const created: Range[] = [];
	const { results, calls } = partnersOf(base.entries, true);
	const active = partnersOf(base.entries);
	const hide = (members: ProjectedEntry[], note: string, block?: string): void => {
		const ids = members.map(entry => entry.sourceEntry.id);
		created.push({ from: ids[0], to: ids.at(-1)!, members: ids, note, ...(block ? { block } : {}) });
	};
	const setBlocks = (entry: ProjectedEntry, blocks: Block[], label: string): void => {
		if (blocks.length) return set(entry, blocks);
		set(entry, null);
		effects.push(`${label}: also removes entry ${entry.sourceEntry.id}`);
		if (!("fold" in operations[current])) hide([entry], "");
	};
	const restore = (targets: string[], label: string): void => {
		const entries = new Set(targets.map(editable));
		for (const entry of entries) {
			const call = active.calls.get(entry.sourceEntry.id) ?? calls.get(entry.sourceEntry.id);
			if (call) entries.add(editable(call.split(".")[0]));
			for (const id of positionalBlockIds(entry.sourceEntry.id, asBlocks(originalContent(entry.sourceEntry)))) {
				const result = active.results.get(id) ?? results.get(id);
				if (result) entries.add(result);
			}
		}
		if (latestAssistant && entries.has(latestAssistant)) throw new Error(`${label} belongs to your current message, whose call is still running`);
		for (const entry of entries) set(entry, originalContent(entry.sourceEntry) as Content);
		const affected = [...entries].map(entry => entry.sourceEntry.id);
		if (affected.length > 1 || label.startsWith("restoreRange")) effects.push(`${label}: restores ${affected.join(", ")}`);
	};

	for (const [index, operation] of operations.entries()) {
		current = index;
		if (!validOperation(operation)) throw new Error(`Operation ${index + 1}: invalid operation shape`);
		try {
			apply(operation);
		} catch (error) {
			throw new Error(`Operation ${index + 1} (${operationLabel(operation)}): ${(error as Error).message}`);
		}
	}

	function apply(operation: Operation): void {
		if ("restore" in operation) {
			restore([operation.restore], operationLabel(operation));
		} else if ("restoreRange" in operation) {
			const range = ranges.get(operation.restoreRange);
			if (!range) throw new Error(`${operation.restoreRange} is not an available fold ID`);
			restore(range.members, operationLabel(operation));
		} else if ("foldRange" in operation) {
			const { from, to, note, summary } = operation.foldRange;
			const start = position.get(present(from))!;
			const end = position.get(present(to))!;
			if (end < start) throw new Error(`foldRange ${from} → ${to} ends before it starts`);
			const members = base.entries.slice(start, end + 1).filter(entry => isEditable(entry.sourceEntry) && contentOf(entry) !== null);
			const carrier = members.find(entry => roleOf(entry) !== "toolResult" && sent(entry));
			if (summary !== undefined && members.length < 2) throw new Error("Use replace to summarize one entry");
			if (summary !== undefined && !carrier) throw new Error("No user or assistant entry to carry the summary");
			for (const member of members) set(editable(member.sourceEntry.id), null);
			if (summary !== undefined) set(carrier!, asText(carrier!, summary));
			hide(members, note);
			effects.push(`${operationLabel(operation)}: folds ${members.map(entry => entry.sourceEntry.id).join(", ")}${summary !== undefined ? ", summary on " + carrier!.sourceEntry.id : ""}`);
		} else if ("dropThinking" in operation) {
			const before = position.get(present(operation.dropThinking.before))!;
			const kept = new Set(operation.dropThinking.except ?? []);
			for (const id of kept) {
				const target = id.includes(".") ? resolveBlock(id) : { entry: present(id) };
				if (roleOf(target.entry) !== "assistant" || position.get(target.entry)! >= before || ("blocks" in target && target.blocks[target.index].type !== "thinking")) {
					throw new Error(`${id} is not an earlier assistant entry or thinking block`);
				}
			}
			const dropped: string[] = [];
			for (const entry of base.entries.slice(0, before)) {
				if (roleOf(entry) !== "assistant" || entry === latestAssistant || contentOf(entry) === null || kept.has(entry.sourceEntry.id)) continue;
				const blocks = blocksOf(entry);
				const ids = stableBlockIds(entry.sourceEntry.id, asBlocks(originalContent(entry.sourceEntry)), blocks);
				const keptBlocks = blocks.filter((block, index) => block.type !== "thinking" || kept.has(ids[index]));
				if (keptBlocks.length === blocks.length) continue;
				dropped.push(...ids.filter((id, index) => !keptBlocks.includes(blocks[index])));
				setBlocks(entry, keptBlocks, operationLabel(operation));
			}
			if (dropped.length) effects.push(`${operationLabel(operation)}: removes ${dropped.join(", ")}`);
		} else if ("fold" in operation) {
			const { entry, blocks, index } = resolveBlock(operation.fold);
			const block = blocks[index];
			if (block.type !== "toolCall") throw new Error(`${operation.fold} is not a tool call; fold takes a call block ID such as ${entry.sourceEntry.id}.c0`);
			const result = active.results.get(operation.fold) ?? results.get(operation.fold);
			if (!result) throw new Error(`${operation.fold} has no result in context to fold`);
			present(result.sourceEntry.id);
			const kept = blocks.filter((_, position) => position !== index);
			setBlocks(entry, kept, operationLabel(operation));
			set(result, null);
			hide([entry, result], operation.note, operation.fold);
			effects.push(`fold ${operation.fold}: also removes its result ${result.sourceEntry.id}`);
		} else if (operation.id.includes(".")) {
			const { entry, blocks, index } = resolveBlock(operation.id);
			const block = blocks[index];
			const replacement = operation.replacement;
			if (block.type === "toolCall" && (replacement === null || typeof replacement !== "object")) throw new Error(`${operation.id} is a tool call; use fold to replace a call together with its result or replace its arguments`);
			if (replacement !== null && typeof replacement === "object" && block.type !== "toolCall") throw new Error("Only a tool call has arguments");
			const next = replacement === null ? [] : [typeof replacement === "string" ? { type: "text", text: replacement } : { ...block, arguments: replacement.arguments }];
			const content = [...blocks.slice(0, index), ...next, ...blocks.slice(index + 1)];
			setBlocks(entry, content, operationLabel(operation));
		} else {
			const entry = present(operation.id);
			if (typeof operation.replacement === "string") return set(entry, asText(entry, operation.replacement));
			if (operation.replacement !== null) throw new Error("Use the tool call block ID to edit its arguments");
			set(entry, null);
			hide([entry], "");
		}
	}

	const edits = base.entries.flatMap((entry): ContextEdit[] => {
		if (!working.has(entry.sourceEntry.id)) return [];
		const content = working.get(entry.sourceEntry.id)!;
		if (JSON.stringify(content) === JSON.stringify(currentOf(entry))) return [];
		const replacement = content === null ? null : { content: content as ContextEditableContent };
		return [{ type: "context_edit", targetId: entry.sourceEntry.id, replacement }];
	});
	return [...edits, ...created.map((data): Draft => ({ type: "custom", customType: RANGE_ENTRY, data }))];
}

/** @example operationLabel({ fold: "a1.c0", note: "x" }) === "fold a1.c0" */
export function operationLabel(operation: Operation): string {
	if ("fold" in operation) return `fold ${operation.fold}`;
	if ("restore" in operation) return `restore ${operation.restore}`;
	if ("restoreRange" in operation) return `restoreRange ${operation.restoreRange}`;
	if ("foldRange" in operation) return `foldRange ${operation.foldRange.from} → ${operation.foldRange.to}`;
	if ("dropThinking" in operation) return `dropThinking before ${operation.dropThinking.before}`;
	return `${operation.replacement === null ? "remove" : "replace"} ${operation.id}`;
}
