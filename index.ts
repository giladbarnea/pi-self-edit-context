import { type AssistantMessage, type Model, type ToolResultMessage, Type } from "@earendil-works/pi-ai";
import {
	defineTool,
	estimateTokens,
	type ContextEditEntry,
	type ExtensionAPI,
	type ReadonlySessionManager,
	type SessionEntry,
	SessionManager,
	type SessionProjection,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { editTable, outlineTable, readTable, statsRenderers } from "./render.ts";
import {
	asBlocks, blockIdsOf, compileOperations, isEditable, operationLabel, originalContent, pairResults,
	positionalBlockIds, rangesOf, replayedOf, systemOrderProblems, validateProjection, visibleEntries,
	type Block, type ContextEdit, type Draft, type Operation, type ProjectedEntry,
} from "./compile.ts";
import { holdSessionFile } from "./session-file.ts";

/** The session's current model, which decides what Pi sends; undefined when none is selected. */
type CurrentModel = Model<string> | undefined;

const PREVIEW_CHARACTERS = 200;
const USER_TEXT_LIMIT = 4000;
const USER_SAMPLE_WEIGHTS = [3, 2, 1, 2, 3] as const;
const DEFAULT_MIN_TOKENS = 2000;
const OUTLINE_TOOL = "context_outline";
const READ_TOOL = "context_read";
/** The first line of a context_read page: its message, inclusive character range and total. */
const READ_HEADER = /^Message (\S+) — characters (\d+)–(\d+) of \d+/;

/** Drafts queued this turn. Pi persists them at the turn boundary, before the next request. */
const pendingDraftsBySession = new Map<string, Draft[]>();
/** Dry-run plans the agent can apply by ID without resending them. They live in memory, so a reload clears them. */
const plansById = new Map<string, { sessionId: string; drafts: Draft[]; breakdown: string; outlineNote: string; effects: string[] }>();
let planCount = 0;

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block) => (block.type === "text" ? block.text : "")).join(" ");
}

/** @example formatTokens(950) === "950"; formatTokens(4123) === "4.1k" */
function formatTokens(tokens: number): string {
	return tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`;
}

/** @example previewOf("first line\nsecond") === "first line"; previewOf("a".repeat(150) + "b".repeat(150)) === "a".repeat(98) + "[…]" + "b".repeat(99) */
function previewOf(text: string): string {
	const firstLine = text.trim().split("\n")[0];
	if (firstLine.length <= PREVIEW_CHARACTERS) return firstLine;
	const kept = (PREVIEW_CHARACTERS - "[…]".length) / 2;
	return `${firstLine.slice(0, Math.floor(kept))}[…]${firstLine.slice(-Math.ceil(kept))}`;
}

/** Estimated tokens of one content block, signatures included, at Pi's four characters per token. */
function blockTokens(block: Block): number {
	if (block.type === "thinking") return Math.ceil(((block.thinking?.length ?? 0) + (block.thinkingSignature?.length ?? 0)) / 4);
	if (block.type === "toolCall") return Math.ceil((block.name.length + JSON.stringify(block.arguments).length) / 4);
	return Math.ceil((block.text?.length ?? 0) / 4);
}

/**
 * Whether Pi sends this block of an assistant message to the model. This mirrors pi-ai's transformMessages, which Pi does
 * not expose to extensions: it drops whole failed or aborted messages, thinking another model wrote, with its signature,
 * and blank unsigned thinking. Exported for test/is-sent-parity.test.mjs, which checks it against Pi's code.
 */
export function isSent(message: AssistantMessage, block: Block, model: Model<string>): boolean {
	if (message.stopReason === "error" || message.stopReason === "aborted") return false;
	if (block.type !== "thinking") return true;
	const sameModel = message.provider === model.provider && message.api === model.api && message.model === model.id;
	return sameModel && Boolean(block.redacted || block.thinkingSignature || block.thinking?.trim());
}

/** Estimated tokens of one block of an assistant message as Pi sends it to the current model; a block Pi drops costs nothing. */
function sentBlockTokens(message: AssistantMessage, block: Block, model: CurrentModel): number {
	return !model || isSent(message, block, model) ? blockTokens(block) : 0;
}

function sentContentTokens(message: AssistantMessage, blocks: Block[], model: CurrentModel): number {
	return blocks.reduce((total, block) => total + sentBlockTokens(message, block, model), 0);
}

/** Assistant entries are the sum of their blocks, so an entry's size always equals its lines in the outline. */
function entryTokens({ messages }: ProjectedEntry, model: CurrentModel): number {
	return messages.reduce((total, message) => {
		if (message.role === "assistant") return total + sentContentTokens(message, message.content, model);
		return total + estimateTokens(message);
	}, 0);
}

function totalTokens(projection: SessionProjection, model: CurrentModel): number {
	return visibleEntries(projection).reduce((total, entry) => total + entryTokens(entry, model), 0);
}

function isEdited(entry: ProjectedEntry): boolean {
	return JSON.stringify(entry.messages.at(-1)!.content) !== JSON.stringify(originalContent(entry.sourceEntry));
}

/** Editable entries whose latest edit removed them from context. */
function removedEntries(projection: SessionProjection): ProjectedEntry[] {
	const latestEdit = new Map<string, ContextEditEntry>();
	for (const { sourceEntry } of projection.entries) if (sourceEntry.type === "context_edit") latestEdit.set(sourceEntry.targetId, sourceEntry);
	return projection.entries.filter(({ sourceEntry, messages }) => messages.length === 0 && latestEdit.get(sourceEntry.id)?.replacement === null);
}

/** Estimated tokens of an entry's stored content, as Pi would send it to the current model. */
function storedTokens(entry: SessionEntry, model: CurrentModel): number {
	const blocks = asBlocks(originalContent(entry));
	if (entry.type === "message" && entry.message.role === "assistant") return sentContentTokens(entry.message, blocks, model);
	return blocks.reduce((total, block) => total + blockTokens(block), 0);
}

/** @example labelled("a1b2c3d4 result, 11-05 22:00, ~5 est.", "hi\nthere") === "a1b2c3d4 result, 11-05 22:00, ~5 est.: hi" */
function labelled(head: string, text: string): string {
	const preview = previewOf(text);
	return preview ? `${head}: ${preview}` : head;
}

/** @example quoteUserText("one\ntwo") === "one\n  | two" */
function quoteUserText(text: string): string {
	return text.replaceAll("\n", "\n  | ");
}

/** @example boundaryBefore("a🙂b", 2) === 1 */
function boundaryBefore(text: string, offset: number): number {
	return offset > 0 && (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

type UserSampleSegment = { start: number; end: number; weight: number };
type TextSpan = { start: number; end: number };

// Weighted line segments, candidate order and partial-line cuts adapted from
// giladbarnea/pi-output-data-toolkit@fb04ce04e6e52fe24a2b57765f678888bc300928:src/smart-truncation.ts (MIT).
// Budget UTF-16 units, the preview's length, rather than Toolkit's UTF-8 bytes; gaps name context_read's code-point offsets.
/** @example userSampleSegments(1) returns [{start: 0, end: 1, weight: 11}] */
function userSampleSegments(lineCount: number): UserSampleSegment[] {
	const segments: UserSampleSegment[] = [];
	USER_SAMPLE_WEIGHTS.forEach((weight, index) => {
		const start = Math.floor(index * lineCount / USER_SAMPLE_WEIGHTS.length);
		const end = Math.max(start + 1, Math.floor((index + 1) * lineCount / USER_SAMPLE_WEIGHTS.length));
		const previous = segments.at(-1);
		if (previous?.start === start && previous.end === end) previous.weight += weight;
		else segments.push({ start, end, weight });
	});
	return segments;
}

/** @example [...sampleLineOrder({start: 0, end: 5}, "center")] returns [2, 1, 3, 0, 4] */
function* sampleLineOrder({ start, end }: TextSpan, direction: "first" | "last" | "center"): Generator<number> {
	if (direction === "first") {
		for (let line = start; line < end; line += 1) yield line;
		return;
	}
	if (direction === "last") {
		for (let line = end - 1; line >= start; line -= 1) yield line;
		return;
	}
	const center = Math.floor((start + end - 1) / 2);
	yield center;
	for (let distance = 1; center - distance >= start || center + distance < end; distance += 1) {
		if (center - distance >= start) yield center - distance;
		if (center + distance < end) yield center + distance;
	}
}

/** @example characterCount("a🙂b") === 3 */
function characterCount(text: string): number {
	return [...text].length;
}

/** @example sampleUserText("abc…".repeat(1200), "abcd1234") starts and ends with excerpts separated by gaps that name their characters. */
function sampleUserText(text: string, id: string): string {
	const lineOffsets = [0, ...Array.from(text.matchAll(/\n/g), (match) => match.index + 1), text.length];
	const segments = userSampleSegments(lineOffsets.length - 1);
	const totalWeight = USER_SAMPLE_WEIGHTS.reduce((sum, weight) => sum + weight, 0);
	const gapMarker = (start: number, end: number): string =>
		`\n  [characters ${start}–${end} omitted; read them with ${READ_TOOL} {"id": ${JSON.stringify(id)}, "offset": ${start}}]\n  | `;
	// Each segment can omit one gap inside its last line; each boundary can omit one between segments.
	const budget = USER_TEXT_LIMIT - (2 * segments.length - 1) * gapMarker(text.length, text.length).length;
	const spans: TextSpan[] = [];
	segments.forEach((segment, index) => {
		let remaining = Math.floor(budget * segment.weight / totalWeight);
		const direction = index === 0 ? "first" : index === segments.length - 1 ? "last" : "center";
		for (const line of sampleLineOrder(segment, direction)) {
			const start = lineOffsets[line];
			const end = lineOffsets[line + 1];
			const quoteCost = line < lineOffsets.length - 2 ? 4 : 0;
			const cost = end - start + quoteCost;
			if (cost <= remaining) {
				if (end > start) spans.push({ start, end });
				remaining -= cost;
				continue;
			}
			if (remaining >= 128) {
				const kept = remaining - quoteCost;
				const headEnd = boundaryBefore(text, start + Math.ceil(kept / 2));
				const tailBoundary = end - Math.floor(kept / 2);
				const tailStart = boundaryBefore(text, tailBoundary) === tailBoundary ? tailBoundary : tailBoundary + 1;
				spans.push({ start, end: headEnd }, { start: tailStart, end });
			}
			break;
		}
	});
	let cursor = 0;
	const excerpts = spans.sort((left, right) => left.start - right.start).map(({ start, end }) => {
		const gap = start > cursor ? gapMarker(characterCount(text.slice(0, cursor)), characterCount(text.slice(0, start)) - 1) : "";
		cursor = end;
		return gap + quoteUserText(text.slice(start, end));
	});
	return excerpts.join("");
}

/** @example userOutlineText("a\nb", "abcd1234") === "a\n  | b" */
function userOutlineText(text: string, id: string): string {
	return text.length <= USER_TEXT_LIMIT ? quoteUserText(text) : sampleUserText(text, id);
}

/** One exact page of a current user message's text, counted in Unicode code points. Throws for anything else or an offset outside its text. */
function userTextPage(projection: SessionProjection, id: string, offset: number): string {
	if (removedEntries(projection).some(({ sourceEntry }) => sourceEntry.id === id)) throw new Error(`${id} is removed by edits; restore it to read it`);
	const entry = visibleEntries(projection).find(({ sourceEntry }) => sourceEntry.id === id);
	if (!entry) throw new Error(`${id} is not an entry in your current context; use a user-message ID from context_outline`);
	const message = entry.messages.at(-1)!;
	if (message.role !== "user") throw new Error(`${id} is not a user message (its role is ${message.role}); ${READ_TOOL} reads user messages only`);
	const characters = [...textOf(message.content)];
	if (!Number.isInteger(offset)) throw new Error(`Offset ${offset} is not a whole number of characters`);
	if (offset >= characters.length) throw new Error(`Offset ${offset} is outside message ${id}, which has ${characters.length} characters`);
	const end = Math.min(offset + USER_TEXT_LIMIT, characters.length);
	const next = end < characters.length ? `\nNext offset: ${end}` : "";
	return `Message ${id} — characters ${offset}–${end - 1} of ${characters.length}${next}\n\n${characters.slice(offset, end).join("")}`;
}

function entryHead(entry: ProjectedEntry, label: string, model: CurrentModel): string {
	const parts = [`${entry.sourceEntry.id} ${label}`, entry.sourceEntry.timestamp.slice(5, 16).replace("T", " "), `~${formatTokens(entryTokens(entry, model))} est.`];
	if (!isEditable(entry.sourceEntry)) parts.push("not editable");
	if (isEditable(entry.sourceEntry) && isEdited(entry)) parts.push("edited");
	return parts.join(", ");
}

/** Pi's usage meter: the provider's count for the last response plus an estimate for what came after; null right after an edit until the next response. */
type ContextUsage = { tokens: number | null } | undefined;

/** @example meterReading({ tokens: 504480 }) === "504.5k tokens by Pi's usage meter" */
function meterReading(usage: ContextUsage): string {
	return usage?.tokens == null ? "unknown until the next response, by Pi's usage meter" : `${formatTokens(usage.tokens)} tokens by Pi's usage meter`;
}

/** @example meterLine({ tokens: 504480 }) === "Context: 504.5k tokens by Pi's usage meter." */
function meterLine(usage: ContextUsage): string {
	return `Context: ${meterReading(usage)}.`;
}

/** The person's limit in Pi's settings: the share of the model's window an outline may not bring the context to. */
const GUARD_SETTING = "selfEditContext.outlineGuardPercent";
const DEFAULT_GUARD_PERCENT = 90;
/** How the guard's refusals begin, so a folded outline's note can tell a refusal from a failure. */
const SETTING_REFUSAL_OPENING = `${GUARD_SETTING} in Pi's settings must be `;
const REFUSAL_OPENINGS = ["Outline refused: ", SETTING_REFUSAL_OPENING];

/** @example formatCount(950312) === "950,312" */
function formatCount(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

/** Outline lines at least this long identify a printed outline; shorter ones, such as a bare bullet, could match by chance. */
const PRINTED_LINE_CHARACTERS = 32;

/** Whether an output prints any line of these outlines, so a partial print counts. @example printsOutline("x\n- a1b2c3d4 user, 12-11 01:00, ~5 est.: hi\n", ["- a1b2c3d4 user, 12-11 01:00, ~5 est.: hi"]) === true */
function printsOutline(output: string, outlines: string[]): boolean {
	return outlines.some((outline) => outline.split("\n").some((line) => line.trim().length >= PRINTED_LINE_CHARACTERS && output.includes(line.trim())));
}

/**
 * Why a result carrying an outline into the model's context is refused, or undefined when it fits: the meter plus the result,
 * counted as Pi's meter counts a tool result, must stay under the lower of the person's percent and Pi's auto-compaction
 * point, the window minus its reserve. A malformed setting refuses every such result until the person fixes it.
 */
function outlineRefusal(usage: { tokens: number; contextWindow: number }, resultTokens: number, setting: unknown, compaction: { enabled: boolean; reserveTokens: number }): string | undefined {
	const percent = setting ?? DEFAULT_GUARD_PERCENT;
	if (typeof percent !== "number" || !(percent > 0 && percent <= 100)) {
		return `${SETTING_REFUSAL_OPENING}a number above 0 and at most 100, not ${JSON.stringify(setting)}. Ask the user to fix it; until then every outline is refused.`;
	}
	const total = usage.tokens + resultTokens;
	const compactionPoint = compaction.enabled ? usage.contextWindow - compaction.reserveTokens : Infinity;
	if (total * 100 < percent * usage.contextWindow && total < compactionPoint) return undefined;
	const limit = Math.min(Math.ceil((percent * usage.contextWindow) / 100), compactionPoint);
	return `Outline refused: it would bring your context to ${formatCount(total)} tokens, past the ${formatCount(limit)} limit. Write it to a file from Code Mode without printing it, and have subagents read the file for you.`;
}

const ESTIMATE_NOTE = "Sizes below are estimates at ~4 characters per token; use them to compare entries, not as real counts.";

/** What the outline shows or collapses as one: an entry with its nested results, or, when hidden, what a fold removed. */
type OutlineUnit = { ids: string[]; lines: string[]; entries: number; tokens: number; thinkingTokens: number; anchor: boolean; hidden?: true };
/** A stretch of the outline to show alone, from one entry ID to another, inclusive. */
type Stretch = { from: string; to: string };

/** One entry as bullets: an assistant entry's blocks nest under it with their own IDs, and each tool result nests under its call. */
function outlineUnit(entry: ProjectedEntry, resultByCall: Map<Block, ProjectedEntry>, model: CurrentModel): OutlineUnit {
	const message = entry.messages.at(-1)!;
	if (message.role !== "assistant") {
		const label = message.role === "toolResult" ? "result (its call is not in context)" : message.role;
		const head = entryHead(entry, label, model);
		const text = textOf(message.content);
		const rendered = message.role === "user" ? userOutlineText(text, entry.sourceEntry.id) : previewOf(text);
		return { ids: [entry.sourceEntry.id], lines: [`- ${head}${rendered ? `: ${rendered}` : ""}`], entries: 1, tokens: entryTokens(entry, model), thinkingTokens: 0, anchor: message.role === "user" };
	}
	const unit: OutlineUnit = { ids: [entry.sourceEntry.id], lines: [`- ${entryHead(entry, "assistant", model)}`], entries: 1, tokens: entryTokens(entry, model), thinkingTokens: 0, anchor: false };
	const ids = blockIdsOf(entry);
	message.content.forEach((block: Block, index: number) => {
		const kind = block.type === "toolCall" ? "call" : ids[index].includes(".n") ? "note" : block.type;
		const tokens = sentBlockTokens(message, block, model);
		const head = `${ids[index]} ${kind}, ~${formatTokens(tokens)} est.`;
		if (block.type === "thinking") {
			unit.thinkingTokens += tokens;
			unit.lines.push(`  - ${head}${block.thinkingSignature ? ", signed" : ""}`);
		} else if (block.type === "toolCall") unit.lines.push(`  - ${labelled(head, `${block.name}(${JSON.stringify(block.arguments)})`)}`);
		else unit.lines.push(`  - ${labelled(head, block.text ?? "")}`);
		const result = block.type === "toolCall" ? resultByCall.get(block) : undefined;
		if (!result) return;
		unit.lines.push(`    - ${labelled(entryHead(result, "result", model), textOf(result.messages.at(-1)!.content))}`);
		unit.entries += 1;
		unit.tokens += entryTokens(result, model);
	});
	return unit;
}

/** @example entryCount(1) === "1 entry"; entryCount(2, "hidden ") === "2 hidden entries" */
function entryCount(count: number, kind = ""): string {
	return `${count} ${kind}entr${count === 1 ? "y" : "ies"}`;
}

/** @example boundsOf(["a1"]) === "a1"; boundsOf(["a1", "b2", "c3"]) === "a1 → c3" */
function boundsOf(ids: string[]): string {
	return ids.length === 1 ? ids[0] : `${ids[0]} → ${ids.at(-1)}`;
}

/** An entry an edit removed, with its original size and first line. */
function removedLine({ sourceEntry }: ProjectedEntry, model: CurrentModel): string {
	const role = sourceEntry.type === "message" ? sourceEntry.message.role : "custom";
	const head = `${sourceEntry.id} ${role === "toolResult" ? "result" : role}, ${sourceEntry.timestamp.slice(5, 16).replace("T", " ")}, ~${formatTokens(storedTokens(sourceEntry, model))} est.`;
	return `  - ${labelled(head, textOf(originalContent(sourceEntry)))}`;
}

/** Estimated tokens of one block of an entry as stored. */
function storedBlockTokens(entry: SessionEntry, blockId: string): number {
	const blocks = asBlocks(originalContent(entry));
	return blockTokens(blocks[positionalBlockIds(entry.id, blocks).indexOf(blockId)]);
}

/**
 * What edits removed, one unit per fold, with the entries still removed. An entry belongs to its latest fold;
 * one whose fold is not on record, such as a fold a compaction cut, is a unit of its own.
 */
function hiddenUnits(projection: SessionProjection, model: CurrentModel, withEntries: boolean): OutlineUnit[] {
	const ranges = rangesOf(projection);
	const foldOf = new Map([...ranges].flatMap(([id, { members }]) => members.map((member) => [member, id] as const)));
	const inContext = new Map(visibleEntries(projection).map(({ sourceEntry }) => [sourceEntry.id, sourceEntry]));
	const folds = Map.groupBy(removedEntries(projection), ({ sourceEntry }) => foldOf.get(sourceEntry.id) ?? sourceEntry.id);
	return [...folds].map(([id, removed]): OutlineUnit => {
		const range = ranges.get(id);
		const ids = removed.map(({ sourceEntry }) => sourceEntry.id);
		// A folded call whose entry stayed for its other blocks is hidden with its result.
		const callEntry = range?.block ? inContext.get(range.from) : undefined;
		const callTokens = callEntry ? storedBlockTokens(callEntry, range!.block!) : 0;
		const tokens = removed.reduce((total, { sourceEntry }) => total + storedTokens(sourceEntry, model), callTokens);
		const head = `- ${range ? `fold ${id}` : "no fold"}, ${entryCount(ids.length)} ${boundsOf(ids)}, ~${formatTokens(tokens)} est. hidden`;
		const wholeNote = (range?.note ?? "").replace(/\s*\n\s*/g, " ");
		const note = withEntries ? wholeNote : previewOf(wholeNote);
		const entries = withEntries ? removed.map((entry) => removedLine(entry, model)) : [];
		return { ids, lines: [note ? `${head}: ${note}` : head, ...entries], entries: ids.length, tokens, thinkingTokens: 0, anchor: false, hidden: true };
	});
}

function totalsOf(units: OutlineUnit[]): { entries: number; tokens: number; thinking: number } {
	return units.reduce((total, unit) => ({ entries: total.entries + unit.entries, tokens: total.tokens + unit.tokens, thinking: total.thinking + unit.thinkingTokens }), { entries: 0, tokens: 0, thinking: 0 });
}

/**
 * @example collapsedLine([unit("a1", 2, 300, 0), unit("b2", 1, 200, 50)]) === "- … 3 entries a1 → b2, ~500 est., ~50 est. in thinking"
 * @example collapsedLine([unit("a1", 1, 8, 0), hiddenUnit(["b2", "c3"], 162)]) === "- … 1 entry a1, ~8 est., and 2 hidden entries b2 → c3, ~162 est."
 */
function collapsedLine(units: OutlineUnit[]): string {
	const parts = [units.filter((unit) => !unit.hidden), units.filter((unit) => unit.hidden)].filter((part) => part.length > 0);
	return `- … ${parts.map((part) => {
		const { entries, tokens, thinking } = totalsOf(part);
		return `${entryCount(entries, part[0].hidden && "hidden ")} ${boundsOf(part.flatMap(({ ids }) => ids))}, ~${formatTokens(tokens)} est.${thinking > 0 ? `, ~${formatTokens(thinking)} est. in thinking` : ""}`;
	}).join(", and ")}`;
}

/** The units from the one that starts with `from` to the one that ends with `to`. Throws when a bound is not an entry line of the outline. */
function stretchOf(units: OutlineUnit[], { from, to }: Stretch): OutlineUnit[] {
	const indexOf = (id: string, position: 0 | -1): number => {
		const index = units.findIndex(({ ids }) => ids.at(position) === id);
		if (index < 0) throw new Error(`${id} is not an entry line of your current outline; use an entry ID, such as a collapsed run's bounds, not a block ID or a result nested under its call`);
		return index;
	};
	const start = indexOf(from, 0);
	const end = indexOf(to, -1);
	if (end < start) throw new Error(`The stretch ${from} → ${to} ends before it starts`);
	return units.slice(start, end + 1);
}

/**
 * List user messages and entries of at least minTokens; collapse each run of other entries into one line.
 * With a stretch, only its entries are listed; the header still gives the whole context.
 * With hidden, what edits removed is outlined too, by the same threshold, where it was.
 */
function outlineOf(projection: SessionProjection, usage: ContextUsage, minTokens: number, model: CurrentModel, stretch: Stretch | undefined, hidden: boolean): string {
	const visible = visibleEntries(projection);
	const resultByCall = pairResults(visible);
	const nestedResults = new Set(resultByCall.values());
	const position = new Map(projection.entries.map(({ sourceEntry }, index) => [sourceEntry.id, index]));
	const units = visible
		.filter((entry) => !nestedResults.has(entry))
		.map((entry) => outlineUnit(entry, resultByCall, model))
		.concat(hidden ? hiddenUnits(projection, model, minTokens <= 0) : [])
		.sort((left, right) => position.get(left.ids[0])! - position.get(right.ids[0])!);
	const shown = stretch ? stretchOf(units, stretch) : units;
	const total = totalTokens(projection, model);
	const body: string[] = [];
	const collapsed: OutlineUnit[] = [];
	let run: OutlineUnit[] = [];
	const flush = (): void => {
		if (run.length > 0) body.push(collapsedLine(run));
		collapsed.push(...run.filter((unit) => !unit.hidden));
		run = [];
	};
	for (const unit of shown) {
		if (unit.anchor || unit.tokens >= minTokens) {
			flush();
			body.push(...unit.lines);
		} else run.push(unit);
	}
	flush();
	const removed = removedEntries(projection).length;
	const shownHidden = totalsOf(shown.filter((unit) => unit.hidden));
	const shownVisible = totalsOf(shown.filter((unit) => !unit.hidden));
	const pointer = removed > 0 ? `, ${removed} removed by edits (show them with {"hidden": true})` : "";
	const removedNote = hidden ? `, ${shownHidden.entries} removed by edits shown in place (~${formatTokens(shownHidden.tokens)} est.)` : pointer;
	const scope = stretch
		? `${shownVisible.entries} entries shown (~${formatTokens(shownVisible.tokens)} est.), from ${stretch.from} to ${stretch.to}, of ${visible.length} in context (~${formatTokens(total)} est.)`
		: `${visible.length} entries shown (~${formatTokens(total)} est.)`;
	const collapseNote = minTokens > 0
		? ` Entries under ${formatTokens(minTokens)} est. are collapsed into runs with their bounds; {"minTokens": 0} shows every entry; add {"from": id, "to": id} to show only the entries from one ID to another, such as a run's bounds.`
		: "";
	const smallEntries = minTokens > 0 ? [smallEntriesLine(collapsed, minTokens, total)] : [];
	return [`${scope}${removedNote}. ${meterLine(usage)} ${ESTIMATE_NOTE}${collapseNote}`, ...smallEntries, ...body].join("\n");
}

/**
 * The total of the entries this outline collapsed into runs, against the whole context's estimate.
 * @example smallEntriesLine([unit("a1", 2, 300, 0), unit("b2", 1, 200, 50)], 2000, 1000) === "Small entries (under 2.0k each): 3 entries, ~500, 50% of the context."
 */
function smallEntriesLine(collapsed: OutlineUnit[], minTokens: number, total: number): string {
	const { entries, tokens } = totalsOf(collapsed);
	const share = total > 0 ? Math.round((tokens / total) * 100) : 0;
	return `Small entries (under ${formatTokens(minTokens)} each): ${entries} entr${entries === 1 ? "y" : "ies"}, ~${formatTokens(tokens)}, ${share}% of the context.`;
}

/** The projection Pi would build after appending the drafts, through Pi's own validation, as its turn boundary does. */
function projectWithEdits(sessionManager: ReadonlySessionManager, drafts: Draft[]): SessionProjection {
	const preview = SessionManager.inMemory(sessionManager.getCwd(), undefined, [sessionManager.getHeader()!, ...sessionManager.getBranch()]);
	for (const draft of drafts) {
		if (draft.type === "context_edit") preview.appendContextEdit(draft.targetId, draft.replacement);
		else preview.appendCustomEntry(draft.customType, draft.data);
	}
	return preview.buildSessionProjection();
}

function editsOf(drafts: Draft[]): ContextEdit[] {
	return drafts.filter((draft): draft is ContextEdit => draft.type === "context_edit");
}

/**
 * The earliest entry the edits change, and its position in the current context: the number of entries in context before it.
 * A restored entry may not be in context yet.
 */
function earliestChange(base: SessionProjection, drafts: Draft[]): { id: string; position: number } {
	const editedIds = new Set(editsOf(drafts).map(({ targetId }) => targetId));
	const index = base.entries.findIndex(({ sourceEntry }) => editedIds.has(sourceEntry.id));
	return { id: base.entries[index].sourceEntry.id, position: visibleEntries({ ...base, entries: base.entries.slice(0, index) }).length };
}

/** The kinds of earlier calls edit_context folds automatically, in the order its report names them. */
const FOLD_KINDS = ["outline", "read"] as const;
type FoldKind = (typeof FOLD_KINDS)[number];
const FOLD_KIND_BY_TOOL = new Map<string, FoldKind>([[OUTLINE_TOOL, "outline"], [READ_TOOL, "read"]]);
type FoldableCall = { kind: FoldKind; entry: ProjectedEntry; blockId: string; result: ProjectedEntry; position: number; stretch: Stretch | undefined };

/** Earlier outline calls, and read calls that returned a page, with their results, outlines first; excludes the agent's current message. */
function foldableCalls(base: SessionProjection): FoldableCall[] {
	const visible = visibleEntries(base);
	const resultByCall = pairResults(visible);
	const latestAssistant = visible.findLast((entry) => entry.messages.at(-1)!.role === "assistant");
	const calls = visible.flatMap((entry, position) => {
		if (entry === latestAssistant || entry.messages.at(-1)!.role !== "assistant") return [];
		const ids = blockIdsOf(entry);
		return (entry.messages.at(-1)!.content as Block[]).flatMap((block, index): FoldableCall[] => {
			const kind = block.type === "toolCall" ? FOLD_KIND_BY_TOOL.get(block.name) : undefined;
			const result = kind ? resultByCall.get(block) : undefined;
			if (!kind || !result || (kind === "read" && !READ_HEADER.test(textOf(result.messages.at(-1)!.content)))) return [];
			const stretch = block.arguments?.from === undefined ? undefined : { from: block.arguments.from, to: block.arguments.to };
			return [{ kind, entry, blockId: ids[index], result, position, stretch }];
		});
	});
	return calls.sort((left, right) => FOLD_KINDS.indexOf(left.kind) - FOLD_KINDS.indexOf(right.kind));
}

/** The short note a folded read leaves: the message and characters it read, and how to get them back. */
function foldedReadNote(read: FoldableCall): string {
	const [, id, start, end] = textOf(read.result.messages.at(-1)!.content).match(READ_HEADER)!;
	return `[Read message ${id}, characters ${start}–${end}. {"restore": "${read.entry.sourceEntry.id}"} brings it back.]`;
}

/**
 * @example outlineSummary("12 entries shown (~3.1k est.), 2 removed by edits") === "showed 12 entries (~3.1k est.)"
 * @example outlineSummary("0 entries shown (~0 est.), from a1 to b2, of 12 in context (~3.1k est.), 6 removed by edits shown in place (~2k est.)") === "showed 0 entries (~0 est.) and 6 removed by edits, from a1 to b2"
 */
function outlineSummary(text: string): string {
	const shown = text.match(/^(\d+) entries shown \((~[^)]+)\)(, from \S+ to \S+(?=, of ))?(?:.*?, (\d+ removed by edits) shown in place)?/);
	// Until 0.1.15, {removed: true} gave a list instead; a session can still hold one until late January 2027.
	if (!shown) return "listed the entries removed by edits";
	return `showed ${shown[1]} entries (${shown[2]})${shown[4] ? ` and ${shown[4]}` : ""}${shown[3] ?? ""}`;
}

/** IDs of the entries a stretch outline covers: those from `from` to `to`, and the results of the calls among them. */
function stretchEntryIds(base: SessionProjection, { from, to }: Stretch): Set<string> {
	const ids = base.entries.map(({ sourceEntry }) => sourceEntry.id);
	const inside = base.entries.slice(ids.indexOf(from), ids.indexOf(to) + 1).map(({ sourceEntry }) => sourceEntry).filter(isEditable);
	const callIds = new Set(inside.flatMap((entry) => asBlocks(originalContent(entry)).flatMap((block) => (block.type === "toolCall" ? [block.id] : []))));
	const results = base.entries.map(({ sourceEntry }) => sourceEntry).filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && callIds.has(entry.message.toolCallId));
	return new Set([...inside, ...results].map((entry) => entry.id));
}

/**
 * Entries an outline listed that are removed once the batch applies: those whose latest removal came after the outline was taken.
 * Entries already removed when it was taken don't count; other outlines' results have notes of their own. A stretch outline lists only its stretch.
 */
function removedSinceOutline(base: SessionProjection, batch: Draft[], outline: FoldableCall): SessionEntry[] {
	const outlineIndex = base.entries.indexOf(outline.result);
	const listed = outline.stretch ? stretchEntryIds(base, outline.stretch) : new Set(base.entries.slice(0, outlineIndex).map(({ sourceEntry }) => sourceEntry.id));
	const latestEdit = new Map<string, { index: number; replacement: ContextEditEntry["replacement"] }>();
	base.entries.forEach(({ sourceEntry }, index) => {
		if (sourceEntry.type === "context_edit") latestEdit.set(sourceEntry.targetId, { index, replacement: sourceEntry.replacement });
	});
	for (const { targetId, replacement } of editsOf(batch)) latestEdit.set(targetId, { index: base.entries.length, replacement });
	return base.entries
		.slice(0, outlineIndex)
		.map(({ sourceEntry }) => sourceEntry)
		.filter((entry) => {
			if (!listed.has(entry.id) || !isEditable(entry) || (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === OUTLINE_TOOL)) return false;
			const edit = latestEdit.get(entry.id);
			return edit !== undefined && edit.index > outlineIndex && edit.replacement === null;
		});
}

/** The note a folded outline leaves: what it showed, which of its entries are removed, and how to get it back; or that it was refused or failed. */
function foldedOutlineNote(base: SessionProjection, batch: Draft[], outline: FoldableCall, model: CurrentModel): string {
	const taken = outline.result.sourceEntry.timestamp.slice(11, 16);
	const folded = new Date().toISOString().slice(11, 16);
	const result = outline.result.messages.at(-1) as ToolResultMessage;
	const text = textOf(result.content);
	if (result.isError) return `[${OUTLINE_TOOL} result folded at ${folded}. It was taken at ${taken} and ${REFUSAL_OPENINGS.some((opening) => text.startsWith(opening)) ? "was refused" : "failed"}.]`;
	const summary = outlineSummary(text);
	const removed = removedSinceOutline(base, batch, outline);
	const size = formatTokens(removed.reduce((total, entry) => total + storedTokens(entry, model), 0));
	const which = removed.length === 1 ? removed[0].id : `the earliest ${removed[0]?.id}, the latest ${removed.at(-1)?.id}`;
	const removedPart = removed.length === 0 ? "none of the entries it lists were removed" : `${removed.length} of the entries it lists were removed (~${size} est.): ${which}`;
	return `[${OUTLINE_TOOL} result folded at ${folded}. It was taken at ${taken} and ${summary}. When folded, ${removedPart}. {"restore": "${outline.entry.sourceEntry.id}"} brings this outline back; context_outline {"hidden": true} shows what edits removed.]`;
}

/**
 * Fold the earlier outlines and reads that sit after the batch's earliest change: they lose the prompt cache anyway, so folding them is free.
 * Those before the earliest change are left, since folding them would move the cache break earlier. So is one whose fold
 * would put a system entry right after an assistant message, which Anthropic rejects; `project` builds the context drafts would give.
 */
function withAutomaticFolds(base: SessionProjection, operations: Operation[], drafts: Draft[], model: CurrentModel, project: (drafts: Draft[]) => SessionProjection, fork: boolean): { drafts: Draft[]; note: string } {
	if (editsOf(drafts).length === 0) return { drafts, note: "" };
	const earliest = earliestChange(base, drafts).position;
	const targeted = new Set(editsOf(drafts).map(({ targetId }) => targetId));
	// A call the batch already changes, such as one it restores, is the agent's own choice; leave it.
	const calls = foldableCalls(base).filter((call) => !targeted.has(call.result.sourceEntry.id) && !targeted.has(call.entry.sourceEntry.id));
	const after = calls.filter((call) => call.position > earliest);
	const left = calls.filter((call) => call.position <= earliest);
	const orderProblems = (candidate: Draft[]): Set<string> => new Set(systemOrderProblems(replayedOf(project(candidate))).map(({ system }) => system));
	validateProjection(base, project(drafts), true, fork);
	// Each candidate is checked together with the folds already accepted, since two folds can misplace what neither does alone.
	const accepted: Operation[] = [];
	const misplaced = after.map((call) => {
		const fold = { fold: call.blockId, note: "" };
		const system = [...orderProblems(compileOperations(base, [...operations, ...accepted, fold]))].at(0);
		if (system === undefined) accepted.push(fold);
		return system;
	});
	const folded = after.filter((_call, index) => misplaced[index] === undefined);
	const skippedNote = after
		.flatMap((call, index) => (misplaced[index] === undefined ? [] : [` Left in place, because folding it would put system entry ${misplaced[index]} right after an assistant message: ${call.kind} ${call.blockId}.`]))
		.join("");
	const leftNote = left.length === 0
		? ""
		: ` Left in place, before the earliest change: ${left.map((call) => `${call.kind} ${call.blockId} (~${formatTokens(entryTokens(call.result, model))} est.)`).join(", ")}; folding one would move the cache break back to it.`;
	if (folded.length === 0) return { drafts, note: leftNote + skippedNote };
	const folds: Operation[] = folded.map((call) => ({ fold: call.blockId, note: call.kind === "read" ? foldedReadNote(call) : foldedOutlineNote(base, drafts, call, model) }));
	const counts = FOLD_KINDS.flatMap((kind) => {
		const count = folded.filter((call) => call.kind === kind).length;
		return count === 0 ? [] : [`${count} earlier ${kind}${count === 1 ? "" : "s"}`];
	});
	const foldedNote = ` Also folds ${counts.join(" and ")} after the earliest change (${folded.map((call) => call.blockId).join(", ")}), at no extra cache cost; each leaves a fit-time note.`;
	return { drafts: compileOperations(base, [...operations, ...folds]), note: foldedNote + leftNote + skippedNote };
}

/** Where the edits break the prompt cache, and how many estimated tokens from there on are reprocessed once. */
function cacheBreak(base: SessionProjection, edited: SessionProjection, drafts: Draft[], model: CurrentModel): { earliest: { id: string; position: number }; entries: number; reprocessed: number } {
	const visible = visibleEntries(base);
	const earliest = earliestChange(base, drafts);
	const positionById = new Map(visible.map((entry, index) => [entry.sourceEntry.id, index]));
	const reprocessed = visibleEntries(edited)
		.filter((entry) => (positionById.get(entry.sourceEntry.id) ?? Infinity) >= earliest.position)
		.reduce((total, entry) => total + entryTokens(entry, model), 0);
	return { earliest, entries: visible.length, reprocessed };
}

/** The effect of edits on the context: tokens freed, where the cache breaks, and how much is reprocessed. */
function effectReport(base: SessionProjection, edited: SessionProjection, drafts: Draft[], model: CurrentModel, hasUnmatchedCalls: boolean): string {
	const { earliest, entries, reprocessed } = cacheBreak(base, edited, drafts, model);
	const edits = editsOf(drafts);
	const before = totalTokens(base, model);
	const after = totalTokens(edited, model);
	return [
		`${edits.length} entr${edits.length === 1 ? "y" : "ies"} changed. ${before >= after ? "Frees" : "Adds"} ~${formatTokens(Math.abs(before - after))} est. tokens (~${formatTokens(before)} → ~${formatTokens(after)}).`,
		`Earliest change: ${earliest.id}, entry ${earliest.position + 1} of ${entries}; ~${formatTokens(reprocessed)} est. tokens from there on are reprocessed without the prompt cache once.`,
		hasUnmatchedCalls ? "All previously paired calls and results stay together." : "Every tool call still has its result.",
	].join(" ");
}

/**
 * Tokens each operation frees when applied alone, so the agent can judge which ones are worth their cache cost. An operation
 * that is valid only after the ones before it, such as editing an entry an earlier one restores, is measured after them.
 */
function operationBreakdown(sessionManager: ReadonlySessionManager, queued: Draft[], base: SessionProjection, operations: Operation[], model: CurrentModel): string {
	if (operations.length < 2) return "";
	const before = totalTokens(base, model);
	const frees = (batch: Operation[]): number => before - totalTokens(projectWithEdits(sessionManager, [...queued, ...compileOperations(base, batch)]), model);
	const DEPENDENT = "after the operations before it";
	const parts = operations.map((operation, index) => {
		try {
			return `${operationLabel(operation)} ~${formatTokens(frees([operation]))}`;
		} catch {
			const earlier = operations.slice(0, index);
			return `${operationLabel(operation)} ~${formatTokens(frees([...earlier, operation]) - frees(earlier))} ${DEPENDENT}`;
		}
	});
	const measured = parts.some((part) => part.endsWith(DEPENDENT)) ? `each measured alone unless marked ${DEPENDENT}` : "each measured alone";
	return ` Per operation, ${measured}: ${parts.join("; ")}.`;
}

const contextOutlineTool = defineTool({
	name: "context_outline",
	label: "Context Outline",
	description: [
		"Outline your current context window. The header gives the real context size from Pi's usage meter; each listed entry gives its ID, role, time and estimated size. Non-user text is a first-line preview.",
		"An assistant entry's thinking, text and tool calls are nested under it with block IDs such as df511fce.t0 (thinking), .x0 (text), .c0 (call) and .n0 (a note an edit inserted), and each tool result is nested under its call.",
		"Block IDs stay the same across edits. Entries changed by an edit are marked edited; {hidden: true} also shows what edits removed, in its place, as folds with their IDs and notes, for restore.",
		`User messages are always listed and keep their line breaks. Up to ${USER_TEXT_LIMIT} UTF-16 code units their text is shown in full; longer messages show sampled excerpts, and each gap names the ${READ_TOOL} call that reads from its start.`,
		`By default, other entries of ${formatTokens(DEFAULT_MIN_TOKENS)}+ est. tokens are listed individually; each run of smaller entries is one line with its bounds, size and thinking. Set minTokens to change the threshold, 0 to list every entry.`,
		"With from and to, only the entries from one entry ID to another are listed, such as one run's or fold's bounds with minTokens 0, while the header still gives the whole context.",
		"Take one outline, plan the full set of edits from it, and apply them in a single edit_context call; edit_context folds earlier outlines and reads after its earliest change.",
	].join(" "),
	parameters: Type.Object({
		hidden: Type.Optional(Type.Boolean({ description: "Also show what edits removed, in its place" })),
		minTokens: Type.Optional(Type.Number({ description: `List non-user entries of at least this many estimated tokens individually; default ${DEFAULT_MIN_TOKENS}, 0 for all` })),
		from: Type.Optional(Type.String({ description: "First entry ID of a stretch to outline alone, such as a collapsed run's first bound; used with to" })),
		to: Type.Optional(Type.String({ description: "Last entry ID of the stretch, inclusive; used with from" })),
	}),
	async execute(_toolCallId, parameters, _signal, _onUpdate, ctx) {
		if ((parameters.from === undefined) !== (parameters.to === undefined)) throw new Error("from and to go together: give both, such as a collapsed run's bounds");
		const stretch = parameters.from === undefined ? undefined : { from: parameters.from, to: parameters.to! };
		const projection = ctx.sessionManager.buildSessionProjection();
		const text = outlineOf(projection, ctx.getContextUsage(), parameters.minTokens ?? DEFAULT_MIN_TOKENS, ctx.model, stretch, parameters.hidden ?? false);
		return { content: [{ type: "text" as const, text }] };
	},
});

const contextReadTool = defineTool({
	name: READ_TOOL,
	label: "Context Read",
	description: [
		`Read the exact text of a user message in your current context, up to ${USER_TEXT_LIMIT} characters (Unicode code points) per call.`,
		"Give a user-message ID from context_outline and a zero-based offset, such as the start a sampled gap names; offset defaults to 0.",
		"Each page gives the message ID, its inclusive character range and the total, then the next offset while text remains.",
		"edit_context folds earlier reads after its earliest change.",
	].join(" "),
	parameters: Type.Object({
		id: Type.String({ description: "A user-message entry ID from context_outline" }),
		// A number, not an integer: Pi's validator would round a fractional offset instead of refusing it.
		offset: Type.Optional(Type.Number({ minimum: 0, description: "Zero-based whole character offset to read from; default 0" })),
	}),
	async execute(_toolCallId, { id, offset }, _signal, _onUpdate, ctx) {
		return { content: [{ type: "text" as const, text: userTextPage(ctx.sessionManager.buildSessionProjection(), id, offset ?? 0) }] };
	},
});

const fitNote = Type.String({ description: "For future curators only: index what the fold contains so they can decide whether to restore it. Not a runtime summary." });
const editContextTool = defineTool({
	name: "edit_context",
	label: "Edit Context",
	description: [
		"Keep the information needed for your mission while removing context noise.",
		"",
		"Use context_outline to identify entries, then read the full content you intend to change.",
		"",
		"Plan the full edit before applying it in one batch. Use IDs from the outline. Base replacements and notes only on content already present.",
		"",
		"Operations:",
		"- {id, replacement}: replace an entry or thinking/text block with text, or remove it with null. To edit an existing call in place, use its block ID with replacement: {arguments: {...}}.",
		"- {fold: callBlockId, note}: remove a call and its result together. Fold notes are metadata, not replacement messages.",
		"- {foldRange: {from, to, note, summary?}}: remove every visible editable entry between the endpoints inclusive. Only a multi-entry range can leave a runtime summary. Do not split a call/result pair.",
		"- {dropThinking: {before, except}}: remove thinking before the named entry, except the named entries or blocks.",
		"- {restore: entryId}: restore only that original entry and tool partners. {restoreRange: foldId}: restore all original members by fold ID from context_outline({hidden:true}).",
		"",
		"dryRun previews the effects without changing context and returns a plan ID. It reports estimated tokens freed, cache rewrite cost, individual operation effects and pairing checks. {apply: planId} commits that exact plan. A refused edit changes nothing and explains why.",
		"",
		"Operations run in order. Edits take effect on the next request. Originals remain in the session file. You cannot edit your current message. Earlier affected outlines fold automatically, with fit-time notes.",
		"",
		"Everything after the earliest change is reprocessed without the prompt cache once. Batch changes to avoid paying that rewrite repeatedly.",
	].join("\n"),
	parameters: Type.Object({
		operations: Type.Optional(
			Type.Array(
				Type.Union([
					Type.Object({ id: Type.String(), replacement: Type.Union([Type.String(), Type.Null(), Type.Object({ arguments: Type.Record(Type.String(), Type.Unknown()) })]) }),
					Type.Object({ fold: Type.String(), note: fitNote }),
					Type.Object({ dropThinking: Type.Object({ before: Type.String(), except: Type.Optional(Type.Array(Type.String())) }) }),
					Type.Object({ restore: Type.String() }),
					Type.Object({ restoreRange: Type.String() }),
					Type.Object({ foldRange: Type.Object({
						from: Type.String(), to: Type.String(), note: fitNote,
						summary: Type.Optional(Type.String({ description: "For the runtime model: the takeaway, not an index. To summarize one entry, replace it instead." })),
					}) }),
				]),
				{ minItems: 1 },
			),
		),
		dryRun: Type.Optional(Type.Boolean({ description: "Report the effect and return a plan ID without applying anything" })),
		apply: Type.Optional(Type.String({ description: "A plan ID from an earlier dry run, to apply that plan" })),
	}),
	async execute(_toolCallId, parameters, _signal, _onUpdate, ctx) {
		const sessionManager = ctx.sessionManager;
		const sessionId = sessionManager.getSessionId();
		const queued = pendingDraftsBySession.get(sessionId) ?? [];
		const base = projectWithEdits(sessionManager, queued);
		const fork = Boolean(sessionManager.getHeader()?.parentSession);

		let drafts: Draft[];
		let breakdown: string;
		let outlineNote: string;
		let effects: string[] = [];
		if (parameters.apply !== undefined) {
			const plan = plansById.get(parameters.apply);
			if (!plan || plan.sessionId !== sessionId) throw new Error(`No dry-run plan ${parameters.apply} in this session; plans are lost on reload, so run the dry run again`);
			({ drafts, breakdown, outlineNote, effects } = plan);
		} else {
			if (!parameters.operations) throw new Error("Give operations, or apply a plan ID from a dry run");
			const operations = parameters.operations as Operation[];
			const project = (candidate: Draft[]): SessionProjection => projectWithEdits(sessionManager, [...queued, ...candidate]);
			({ drafts, note: outlineNote } = withAutomaticFolds(base, operations, compileOperations(base, operations, { effects }), ctx.model, project, fork));
			breakdown = operationBreakdown(sessionManager, queued, base, operations, ctx.model);
		}

		if (editsOf(drafts).length === 0) throw new Error("Nothing to apply: these operations leave the context as it is, for example restoring entries that are not edited");
		const edited = projectWithEdits(sessionManager, [...queued, ...drafts]);
		const inherited = validateProjection(base, edited, true, fork);
		const implied = effects.length === 0 ? "" : ` Implied effects: ${effects.join("; ")}.`;
		const report = effectReport(base, edited, drafts, ctx.model, inherited) + implied + outlineNote + breakdown;

		if (parameters.dryRun) {
			const planId = `plan-${++planCount}`;
			plansById.set(planId, { sessionId, drafts, breakdown, outlineNote, effects });
			return { content: [{ type: "text" as const, text: `Dry run, nothing applied. Context now: ${meterReading(ctx.getContextUsage())}. ${report} To apply exactly this, call edit_context with {"apply": "${planId}"}.` }] };
		}
		pendingDraftsBySession.set(sessionId, [...queued, ...drafts]);
		if (parameters.apply !== undefined) plansById.delete(parameters.apply);
		const meter = `Context before this edit: ${meterReading(ctx.getContextUsage())}; the meter updates after your next response.`;
		return { content: [{ type: "text" as const, text: `Applied from your next request. ${meter} ${report}` }] };
	},
});

export default function selfEditContext(pi: ExtensionAPI): void {
	holdSessionFile(pi);
	const outline = { ...contextOutlineTool, ...statsRenderers(contextOutlineTool.label, outlineTable) };
	const read = { ...contextReadTool, ...statsRenderers(contextReadTool.label, readTable) };
	// Pi rebuilds the whole context for each turn_end handler, so listen only while an edit waits for its turn to end.
	let stopListening: (() => void) | undefined;
	const commitAtTurnEnd = (): void => {
		stopListening ??= pi.on("turn_end", (event, ctx) => {
			stopListening!();
			stopListening = undefined;
			const sessionId = ctx.sessionManager.getSessionId();
			const drafts = pendingDraftsBySession.get(sessionId)!;
			pendingDraftsBySession.delete(sessionId);
			return { entries: [...event.entries, ...drafts] };
		});
	};
	const edit = {
		...editContextTool,
		...statsRenderers(editContextTool.label, editTable),
		async execute(...call: Parameters<typeof editContextTool.execute>) {
			const result = await editContextTool.execute(...call);
			if (pendingDraftsBySession.has(call[4].sessionManager.getSessionId())) commitAtTurnEnd();
			return result;
		},
	};
	pi.registerTool(outline);
	pi.registerTool(read);
	pi.registerTool(edit);
	const tools = new Map<string, object>([outline, read, edit].map((tool) => [tool.name, tool]));
	// Pretty Codemode asks here for a nested call's renderers, so a nested context_* call draws like its direct row.
	pi.events.on("pi-tool-renderers:lookup", (request) => {
		const tool = tools.get((request as { toolName: string }).toolName);
		if (tool) Object.assign(request as object, { renderers: tool });
	});
	// A call another tool made, such as a Code Mode script's, returns its outline to that tool, not to the model's context.
	// That tool's own result carries the outline into the context only if it prints some of it, and then it is measured like an outline.
	const outlinesByCaller = new Map<string, string[]>();
	pi.on("tool_result", (event, ctx) => {
		if (event.toolName === OUTLINE_TOOL && event.parentToolCallId !== undefined) {
			outlinesByCaller.set(event.parentToolCallId, [...(outlinesByCaller.get(event.parentToolCallId) ?? []), textOf(event.content)]);
			return;
		}
		const nested = outlinesByCaller.get(event.toolCallId) ?? [];
		outlinesByCaller.delete(event.toolCallId);
		if (event.toolName !== OUTLINE_TOOL && !printsOutline(textOf(event.content), nested)) return;
		const usage = ctx.getContextUsage();
		if (usage?.tokens == null) return;
		const resultTokens = estimateTokens({ role: "toolResult", content: event.content } as Parameters<typeof estimateTokens>[0]);
		const setting = (pi.getSettings() as { selfEditContext?: { outlineGuardPercent?: unknown } }).selfEditContext?.outlineGuardPercent;
		// Pi's own resolver over Pi's merged settings: model override, then the setting, then Pi's default.
		const compaction = SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);
		const refusal = outlineRefusal({ tokens: usage.tokens, contextWindow: usage.contextWindow }, resultTokens, setting, compaction);
		if (refusal) return { content: [{ type: "text" as const, text: refusal }], isError: true };
	});
}
