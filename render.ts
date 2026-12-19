// Stats-only renderers for context_outline, context_read and edit_context (issue 14): a header row, then a flush-left table.
// They read only the model-facing text and the call's arguments; what the model receives and what the session stores are unchanged.
// Text that does not parse exactly, or whose counts do not add up, is shown as is under the tool's label.
import type { Theme, ThemeColor, ToolDefinition, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { type Component, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Plain text and its color; columns are padded before coloring, so they align. */
type Cell = { text: string; token?: ThemeColor; bold?: boolean };
/** What a result shows: the header's facts, the column names, and the rows. */
type Table = { summary: Cell[]; columns?: string[]; rows: Cell[][] };
type ToolResult = { content: Array<{ type: string; text?: string }> };
type Group = { entries: number; tokens: number; locked: number };
/** What Pi tells a renderer about its call; Pi does not export the type by name. */
type ToolRenderContext = Parameters<NonNullable<ToolDefinition["renderResult"]>>[3];

const COLUMN_GAP = "  ";
const BIG_TOKENS = 2000;
/** Lines of unrecognized text shown while collapsed, as Pi's own fallback shows. */
const RAW_PREVIEW_LINES = 10;
const SIZE = String.raw`~(-?[\d.]+k?)`;
/** A size the parser does not keep, so it adds no capture group. */
const ANY_SIZE = String.raw`~-?[\d.]+k?`;
/** Pi writes 8 hex digits, but entries from other writers can have other IDs; a dot starts a block ID. */
const ENTRY_ID = String.raw`[^\s,.]+`;
const BLOCK_ID = String.raw`${ENTRY_ID}\.[a-z]\d+`;
/** Any text to the end of the line: previews can hold carriage returns and line separators, which "." does not match. */
const REST = String.raw`[^\n]*`;
const TIME = String.raw`\d\d-\d\d \d\d:\d\d`;
const METER = String.raw`(?:([\d.]+k?) tokens|unknown until the next response,) by Pi's usage meter`;
const ESTIMATE_NOTE = String.raw`Sizes below are estimates at ~4 characters per token; use them to compare entries, not as real counts\.`;

const OUTLINE_HEADER = new RegExp(
	String.raw`^(?:(\d+) entries shown \(${SIZE} est\.\)|(\d+) entries shown \(${SIZE} est\.\), from (${ENTRY_ID}) to (${ENTRY_ID}), of (\d+) in context \(${SIZE} est\.\))` +
		String.raw`(?:, (\d+) removed by edits \(list them with \{"removed": true\}\))?\. Context: ${METER}\. ${ESTIMATE_NOTE}( Entries under [\d.]+k? est\. are collapsed into runs ${REST})?$`,
);
const SMALL_ENTRIES = /^Small entries \(under [\d.]+k? each\): (\d+) entr(?:y|ies), ~[\d.]+k?, \d+% of the context\.$/;
const OUTLINE_ENTRY = new RegExp(String.raw`^(    )?- (${ENTRY_ID}) (\w+(?: \(its call is not in context\))?), ${TIME}, ${SIZE} est\.(, not editable)?(?:, edited)?(?:: ${REST})?$`);
const OUTLINE_BLOCK = new RegExp(String.raw`^  - ${BLOCK_ID} \w+, ${ANY_SIZE} est\.(?:, signed|: ${REST})?$`);
const OUTLINE_RUN = new RegExp(String.raw`^- … (\d+) entr(?:y|ies) ${ENTRY_ID}(?: → ${ENTRY_ID})?, ${SIZE} est\.(?:, ${ANY_SIZE} est\. in thinking)?$`);
/** A quoted line of a user message, or a bracketed note where its text is cut; older outlines word the note differently. */
const USER_CONTINUATION = new RegExp(String.raw`^ {2}(?:\| ${REST}|\[${REST}\])$`);
const REMOVED_HEADER = /^(\d+) entr(?:y|ies) removed by edits; \{"restore": id\} brings one back:$/;
const REMOVED_ENTRY = new RegExp(String.raw`^- ${ENTRY_ID} (\w+), ${TIME}, ${SIZE} est\.(?:: ${REST})?$`);
const NONE_REMOVED = "No entries are removed by edits.";

const READ_PAGE = /^Message (\S+) — characters (\d+)–(\d+) of (\d+)(?:\nNext offset: (\d+))?\n\n([\s\S]+)$/;

const EDIT_RECEIPT = new RegExp(
	"^" +
		// Receipts stored before the meter was reported have no meter sentence.
		String.raw`(?:(Dry run), nothing applied\. (?:Context now: ${METER}\. )?|Applied from your next request\. (?:Context before this edit: ${METER}; the meter updates after your next response\. )?)` +
		String.raw`(\d+) entr(?:y|ies) changed\. (Frees|Adds) ${SIZE} est\. tokens \(${SIZE} → ${SIZE}\)\. ` +
		String.raw`Earliest change: ${ENTRY_ID}, entry \d+ of \d+; ${SIZE} est\. tokens from there on are reprocessed without the prompt cache once\. ` +
		String.raw`(?:Every tool call still has its result|All previously paired calls and results stay together)\.` +
		// Block IDs hold periods, so the implied effects end only where the next sentence of the receipt begins.
		String.raw`(?: Implied effects: (.+?)\.(?= Also folds| Left in place| Per operation| To apply|$))?` +
		String.raw`(?: Also folds (\d+ earlier (?:outline|read)s?(?: and \d+ earlier (?:outline|read)s?)?) after the earliest change \(${BLOCK_ID}(?:, ${BLOCK_ID})*\), at no extra cache cost; each leaves a (?:fit-time note|note on how to restore it)\.)?` +
		String.raw`(?: Left in place, before the earliest change: ((?:outline|read) ${BLOCK_ID} \(${ANY_SIZE} est\.\)(?:, (?:outline|read) ${BLOCK_ID} \(${ANY_SIZE} est\.\))*); folding one would move the cache break back to it\.)?` +
		String.raw`((?: Left in place, because folding it would put system entry ${ENTRY_ID} right after an assistant message: (?:outline|read) ${BLOCK_ID}\.)*)` +
		String.raw`(?: Per operation, each measured alone(?: unless marked after the operations before it)?: (.+?)\.)?` +
		String.raw`(?: To apply exactly this, call edit_context with \{"apply": "plan-\d+"\}\.)?$`,
);
const OPERATION_PART = new RegExp(String.raw`^(fold|restore|restoreRange|foldRange|dropThinking|remove|replace) .+? ${SIZE}( after the operations before it)?$`);

/** @example tokensOf("3.9k") === 3900; tokensOf("89") === 89 */
function tokensOf(size: string): number {
	return size.endsWith("k") ? Math.round(Number(size.slice(0, -1)) * 1000) : Number(size);
}

/** Formats like the tools' own sizes. @example sizeOf(94) === "~94"; sizeOf(3900) === "~3.9k" */
function sizeOf(tokens: number): string {
	return `~${tokens < 1000 ? String(tokens) : `${(tokens / 1000).toFixed(1)}k`}`;
}

/** @example plural(1, "entry", "entries") === "1 entry" */
function plural(count: number, one: string, many: string): string {
	return `${count} ${count === 1 ? one : many}`;
}

function textOf(result: ToolResult): string {
	return result.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

function sizeCell(tokens: number): Cell {
	return tokens >= BIG_TOKENS ? { text: sizeOf(tokens), token: "warning", bold: true } : { text: sizeOf(tokens) };
}

function addTo(groups: Map<string, Group>, type: string, entries: number, size: string, locked: boolean): void {
	const group = groups.get(type) ?? { entries: 0, tokens: 0, locked: 0 };
	groups.set(type, { entries: group.entries + entries, tokens: group.tokens + tokensOf(size), locked: group.locked + (locked ? entries : 0) });
}

/** One row per type, largest first, then the collapsed runs, whose types the outline does not list. */
function typeRows(groups: Map<string, Group>, runs: Group | undefined): Cell[][] {
	const listed = [...groups].sort((left, right) => right[1].tokens - left[1].tokens);
	const rows = listed.map(([type, group]): Cell[] => [
		{ text: type },
		{ text: String(group.entries) },
		sizeCell(group.tokens),
		group.locked > 0 ? { text: `${group.locked} not editable`, token: "muted" } : { text: "" },
	]);
	if (runs) rows.push([{ text: "in runs", token: "muted" }, { text: String(runs.entries) }, sizeCell(runs.tokens), { text: "types not listed", token: "dim" }]);
	return rows;
}

/** The entries an outline lists, by type; undefined unless every line has a known shape and the counts add up to the header's. */
export function outlineTable(text: string): Table | undefined {
	if (text === NONE_REMOVED) return { summary: [{ text: "no entries removed by edits" }], rows: [] };
	const [first = "", ...rest] = text.split("\n");
	const removedHeader = REMOVED_HEADER.exec(first);
	if (removedHeader) return removedTable(Number(removedHeader[1]), rest.filter(line => !line.startsWith("Fold ")));
	const header = OUTLINE_HEADER.exec(first);
	if (!header) return undefined;
	const [, wholeCount, wholeSize, stretchCount, stretchSize, from, to, contextCount, contextSize, removed, meter, collapsed] = header;
	// Outlines stored before the small-entry total was reported have no such line.
	const small = collapsed ? SMALL_ENTRIES.exec(rest[0] ?? "") : null;
	if (small) rest.shift();
	const groups = new Map<string, Group>();
	const runs = new Map<string, Group>();
	let lastEntry = "";
	for (const line of rest) {
		const entry = OUTLINE_ENTRY.exec(line);
		const run = OUTLINE_RUN.exec(line);
		if (entry) {
			addTo(groups, entry[3]!, 1, entry[4]!, Boolean(entry[5]));
			lastEntry = entry[1] ? "result" : entry[3]!;
		} else if (run) {
			addTo(runs, "in runs", Number(run[1]), run[2]!, false);
			lastEntry = "";
		} else if (!OUTLINE_BLOCK.test(line) && !(lastEntry === "user" && USER_CONTINUATION.test(line))) return undefined;
	}
	const listed = [...groups.values(), ...runs.values()].reduce((total, group) => total + group.entries, 0);
	if (listed !== Number(wholeCount ?? stretchCount)) return undefined;
	if (small && Number(small[1]) !== (runs.get("in runs")?.entries ?? 0)) return undefined;
	const meterCell: Cell = { text: meter ? `meter ${meter}` : "meter unknown", token: "muted" };
	const scope: Cell[] = from ? [{ text: `from ${from} to ${to}`, token: "muted" }, { text: `of ${contextCount} in context (~${contextSize} est.)`, token: "muted" }] : [];
	return {
		summary: [
			{ text: plural(listed, "entry", "entries") },
			{ text: `~${wholeSize ?? stretchSize} est.` },
			...scope,
			meterCell,
			...(removed ? [{ text: `${removed} removed by edits`, token: "muted" as const }] : []),
		],
		columns: ["type", "entries", "est.", ""],
		rows: typeRows(groups, runs.get("in runs")),
	};
}

function removedTable(count: number, lines: string[]): Table | undefined {
	const groups = new Map<string, Group>();
	for (const line of lines) {
		const entry = REMOVED_ENTRY.exec(line);
		if (!entry) return undefined;
		addTo(groups, entry[1]!, 1, entry[2]!, false);
	}
	if (lines.length !== count) return undefined;
	const tokens = [...groups.values()].reduce((total, group) => total + group.tokens, 0);
	return {
		summary: [{ text: `${plural(count, "entry", "entries")} removed by edits` }, { text: `${sizeOf(tokens)} est.` }],
		columns: ["type", "entries", "est.", ""],
		rows: typeRows(groups, undefined),
	};
}

/** The page's message, range and lines; undefined unless the range, the text's length and the next offset agree. */
export function readTable(text: string): Table | undefined {
	const page = READ_PAGE.exec(text);
	if (!page) return undefined;
	const [, id, start, end, total, next, body] = page;
	const [first, last, length] = [Number(start), Number(end), Number(total)];
	if ([...body!].length !== last - first + 1) return undefined;
	if (next === undefined ? last + 1 !== length : Number(next) !== last + 1 || last + 1 >= length) return undefined;
	const lines = body!.split("\n").length;
	return {
		summary: [{ text: id!, token: "accent" }],
		rows: [
			[{ text: "range", token: "muted" }, { text: `chars ${start}–${end} of ${total}` }],
			[{ text: "page", token: "muted" }, next === undefined ? { text: `${plural(lines, "line", "lines")} · whole message` } : { text: `${plural(lines, "line", "lines")} · next offset ${next}`, token: "warning" }],
		],
	};
}

/** The kind an edit_context operation has, as the receipt names it. */
function operationKind(operation: Record<string, unknown>): string {
	if ("id" in operation) return operation.replacement === null ? "remove" : "replace";
	return Object.keys(operation)[0]!;
}

/** The operations by kind, with the sizes the receipt gives for them, each measured alone. */
function operationRows(breakdown: string | undefined, operations: unknown): Cell[][] | undefined {
	const kinds = new Map<string, { count: number; tokens: number | undefined; dependent: boolean }>();
	const add = (kind: string, tokens: number | undefined, dependent: boolean): void => {
		const group = kinds.get(kind) ?? { count: 0, tokens: 0, dependent: false };
		kinds.set(kind, { count: group.count + 1, tokens: tokens === undefined || group.tokens === undefined ? undefined : group.tokens + tokens, dependent: group.dependent || dependent });
	};
	if (breakdown !== undefined) {
		for (const part of breakdown.split("; ")) {
			const operation = OPERATION_PART.exec(part);
			if (!operation) return undefined;
			add(operation[1]!, tokensOf(operation[2]!), Boolean(operation[3]));
		}
	} else if (Array.isArray(operations)) for (const operation of operations) add(operationKind(operation), undefined, false);
	else return [[{ text: "operations" }, { text: "not given", token: "dim" }, { text: "not given", token: "dim" }, { text: "" }]];
	return [...kinds].map(([kind, group]): Cell[] => [
		{ text: kind },
		{ text: String(group.count) },
		group.tokens === undefined ? { text: "not given", token: "dim" } : sizeCell(group.tokens),
		group.dependent ? { text: "after the operations before it", token: "muted" } : { text: "" },
	]);
}

/** @example foldedKinds(["outline", "read", "outline"]) === "2 outlines and 1 read" */
function foldedKinds(kinds: string[]): string {
	return ["outline", "read"]
		.flatMap((kind) => {
			const count = kinds.filter((candidate) => candidate === kind).length;
			return count === 0 ? [] : [plural(count, kind, `${kind}s`)];
		})
		.join(" and ");
}

/** The receipt's effect and its operations; undefined unless the receipt has exactly the shape edit_context writes. */
export function editTable(text: string, args: Record<string, unknown>): Table | undefined {
	const receipt = EDIT_RECEIPT.exec(text);
	if (!receipt) return undefined;
	const [, dryRun, , , changed, direction, , before, after, reprocessed, implied, autoFolds, leftBefore, leftSystem, breakdown] = receipt;
	const impliedEffects = implied?.split("; ") ?? [];
	const operations = operationRows(breakdown, args.operations);
	if (!operations) return undefined;
	const autoCount = [...(autoFolds ?? "").matchAll(/(\d+) earlier/g)].reduce((total, match) => total + Number(match[1]), 0);
	const leftKinds = [...`${leftBefore ?? ""}${leftSystem ?? ""}`.matchAll(new RegExp(String.raw`(outline|read) ${BLOCK_ID}`, "g"))].map((match) => match[1]!);
	return {
		summary: [
			dryRun ? { text: "dry run", token: "warning" } : { text: "applied", token: "success" },
			{ text: `${plural(Number(changed), "entry", "entries")} changed` },
			{ text: `~${before} → ~${after} est.`, token: direction === "Frees" ? "success" : "warning", bold: true },
			{ text: `~${reprocessed} uncached once`, token: "muted" },
		],
		columns: ["change", "count", "alone, est.", ""],
		rows: [
			...operations,
			...(impliedEffects.length > 0 ? [[{ text: "implied", token: "muted" as const }, { text: String(impliedEffects.length) }, { text: "with the above", token: "dim" as const }, { text: impliedEffects.join("; "), token: "muted" as const }]] : []),
			...(autoFolds ? [[{ text: "auto-fold", token: "muted" as const }, { text: String(autoCount) }, { text: "not given", token: "dim" as const }, { text: autoFolds.replaceAll("earlier ", ""), token: "muted" as const }]] : []),
			...(leftKinds.length > 0 ? [[{ text: "left in place", token: "muted" as const }, { text: String(leftKinds.length) }, { text: "not folded", token: "dim" as const }, { text: foldedKinds(leftKinds), token: "muted" as const }]] : []),
		],
	};
}

/** Rows rendered once per width: clipped with "…" while collapsed, wrapped when expanded, so nothing is cut.
 * Indented rows follow behind a two-column lead (spaces, or the faint rule), clipped or wrapped under it. */
class Rows implements Component {
	private readonly rows: string[];
	private readonly wrap: boolean;
	private readonly indented: string[];
	private readonly lead: string;
	private width?: number;
	private lines: string[] = [];
	constructor(rows: string[], wrap: boolean, indented: string[] = [], lead = "  ") {
		this.rows = rows;
		this.wrap = wrap;
		this.indented = indented;
		this.lead = lead;
	}
	invalidate(): void {
		this.width = undefined;
	}
	render(width: number): string[] {
		if (this.width === width) return this.lines;
		const fit = (row: string, rowWidth: number): string[] => (this.wrap ? wrapTextWithAnsi(row, rowWidth) : [truncateToWidth(row, rowWidth, "…")]);
		this.lines = [...this.rows.flatMap((row) => fit(row, width)), ...this.indented.flatMap((row) => fit(row, Math.max(1, width - 2)).map((part) => this.lead + part))];
		this.width = width;
		return this.lines;
	}
}

function paint(theme: Theme, cell: Cell, text = cell.text): string {
	return theme.fg(cell.token ?? "text", cell.bold ? theme.bold(text) : text);
}

function label(theme: Theme, bullet: ThemeColor, name: string): string {
	return `${theme.fg(bullet, "● ")}${theme.fg("text", theme.bold(name))}`;
}

/** Header row: the label and the summary facts. Then a muted row of column names and the data rows, padded per column. */
function tableRows(theme: Theme, name: string, table: Table): string[] {
	const header = [label(theme, "accent", name), ...table.summary.map((cell) => paint(theme, cell))].join(theme.fg("dim", " · "));
	const grid: Cell[][] = table.columns && table.rows.length > 0 ? [table.columns.map((text): Cell => ({ text, token: "muted" })), ...table.rows] : table.rows;
	const widths = (grid[0] ?? []).map((_, column) => Math.max(...grid.map((row) => row[column]?.text.length ?? 0)));
	const rows = grid.map((row) => row.map((cell, column) => paint(theme, cell, column === row.length - 1 ? cell.text : cell.text.padEnd(widths[column]!))).join(COLUMN_GAP));
	return [header, ...rows];
}

/** Text the renderer does not recognize, under the tool's label: the first lines while collapsed, all of it when expanded. */
function rawRows(theme: Theme, name: string, text: string, context: ToolRenderContext): Component {
	const lines = text.split("\n");
	const shown = context.expanded ? lines : lines.slice(0, RAW_PREVIEW_LINES);
	const more = lines.length - shown.length;
	const hint = more > 0 ? [`${theme.fg("muted", `... (${more} more lines,`)} ${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`] : [];
	const head = `${label(theme, "muted", name)}${theme.fg("dim", " · not recognized, shown as is")}`;
	return new Text([head, ...shown.map((line) => theme.fg("toolOutput", line)), ...hint].join("\n"), 0, 0);
}

/** An error or refusal: the red label and its first line; the rest only when expanded, wrapped then so nothing is cut. */
function errorRows(theme: Theme, name: string, text: string, expanded: boolean): Component {
	const [first, ...rest] = text.split("\n");
	const head = `${label(theme, "error", name)}${theme.fg("dim", " · ")}${theme.fg("error", first!)}`;
	return new Rows([head], expanded, expanded ? rest.map((line) => theme.fg("error", line)) : []);
}

/** Parsed tables by result content, so a redraw, resize or expansion does not parse again. */
const parsedByContent = new WeakMap<object, Table | undefined>();

type Parse = (text: string, args: Record<string, unknown>) => Table | undefined;

/** renderShell, renderCall and renderResult for one tool: the label while it runs, then its table, its error, or its text as is. */
export function statsRenderers(name: string, parse: Parse) {
	return {
		renderShell: "self" as const,
		renderCall: (_args: unknown, theme: Theme, context: ToolRenderContext): Component => new Rows(context.isPartial ? [label(theme, "warning", name)] : [], false),
		renderResult: (result: ToolResult, options: ToolRenderResultOptions, theme: Theme, context: ToolRenderContext): Component => {
			const text = textOf(result);
			if (context.isError) return errorRows(theme, name, text, options.expanded);
			if (!parsedByContent.has(result.content)) parsedByContent.set(result.content, parse(text, (context.args ?? {}) as Record<string, unknown>));
			const table = parsedByContent.get(result.content);
			if (!table) return rawRows(theme, name, text, context);
			const [header, ...rows] = tableRows(theme, name, table);
			// The table sits behind a faint rule under the header's bullet (Gilad, Dec 9: indent B, as Code Mode draws nested calls).
			return new Rows([header!], options.expanded, rows, `${theme.fg("borderMuted", "│")} `);
		},
	};
}
