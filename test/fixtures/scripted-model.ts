// A deterministic stand-in for the model. It acts like an agent that edits its own context:
// it reads the outline, picks targets by role and text, edits them, then records what it sees next.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type ScriptStep = (messages: any[], context: any) => ReturnType<typeof fauxAssistantMessage>;

const logPath = process.env.SCRIPTED_MODEL_LOG!;
const scriptName = process.env.SCRIPTED_MODEL_SCRIPT!;

function lastToolResultText(messages: any[]): string {
	const result = messages.findLast((message) => message.role === "toolResult");
	return result.content.map((block: any) => block.text ?? "").join("\n");
}

function outlineId(outline: string, role: string, textFragment: string): string {
	const line = outline.split("\n").find((candidate) => new RegExp(`^\\s*- \\S+ ${role}\\b`).test(candidate) && candidate.includes(textFragment));
	if (!line) throw new Error(`No ${role} line containing "${textFragment}" in outline:\n${outline}`);
	return line.trim().split(" ")[1];
}

function assistantEntryIds(outline: string): string[] {
	return outline.split("\n").flatMap((line) => line.match(/^- (\S+) assistant/)?.[1] ?? []);
}

function recordContext(messages: any[]): void {
	appendFileSync(logPath, JSON.stringify(messages.filter((message) => message.role !== "system")) + "\n");
}

function signedThinking(label: string) {
	return { ...fauxThinking(label + "t".repeat(400 - label.length)), thinkingSignature: "s".repeat(3600) };
}

const readNull = () => fauxToolCall("read", { path: "/dev/null" });
/** Turns the extra tool on or off mid-turn, so Pi records a system entry (toolsAdded or toolsRemoved) after the call's result. */
const toggleExtra = () => fauxAssistantMessage(fauxToolCall("toggle_extra", {}));

/** The result entry nested under a call block in an outline. */
function resultIdOfCall(outline: string, callBlockId: string): string {
	const lines = outline.split("\n");
	const callLine = lines.findIndex((line) => line.startsWith(`  - ${callBlockId} call`));
	const result = lines[callLine + 1]?.match(/^    - (\S+) result/);
	if (!result) throw new Error(`No result under ${callBlockId} in outline:\n${outline}`);
	return result[1];
}
/** Deterministic random numbers, so a failing monkey run replays from its seed. */
function seededRandom(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
	};
}

type Observation = { order: string[]; roles: Map<string, string>; edited: string[]; blocks: { id: string; kind: string }[]; removed: string[] };

/** Parse the last two outlines the monkey asked for, both with {minTokens: 0}: one plain, one with {hidden: true}. */
function observe(messages: any[]): Observation {
	const [outlineText, hiddenText] = messages.filter((message) => message.role === "toolResult").slice(-2).map((message) => message.content[0].text as string);
	const observation: Observation = { order: [], roles: new Map(), edited: [], blocks: [], removed: [] };
	for (const line of outlineText.split("\n")) {
		const block = line.match(/^\s*- ([0-9a-f]{8}\.[a-z]\d+) (\w+)/);
		if (block) {
			observation.blocks.push({ id: block[1], kind: block[2] });
			continue;
		}
		const entry = line.match(/^\s*- ([0-9a-f]{8}) (\w+)/);
		if (!entry) continue;
		observation.order.push(entry[1]);
		observation.roles.set(entry[1], entry[2]);
		if (/, edited(:|$)/.test(line)) observation.edited.push(entry[1]);
	}
	for (const line of hiddenText.split("\n")) {
		const entry = line.match(/^  - ([0-9a-f]{8}) /);
		if (entry) observation.removed.push(entry[1]);
	}
	return observation;
}

function createMonkey(seed: number, acts: number): ScriptStep {
	const random = seededRandom(seed);
	const pick = <T>(items: T[]): T => items[Math.floor(random() * items.length)];
	let next: "start" | "observe" | "act" | "after-act" | "final-observe" | "restore-all" | "finish" = "start";
	let actCount = 0;
	let noteCount = 0;
	const note = () => `NOTE-${seed}-${++noteCount}`;
	// Like an agent remembering IDs from earlier outlines: every ID ever seen, used instead of the current ones 30% of the time.
	const remembered: Observation = { order: [], roles: new Map(), edited: [], blocks: [], removed: [] };
	const foldedEntries = new Set<string>();
	const foldedBlocks = new Set<string>();
	const trackFold = (operation: { fold: string; note: string }) => {
		foldedEntries.add(operation.fold.split(".")[0]);
		foldedBlocks.add(operation.fold);
		return operation;
	};
	const remember = (seen: Observation): void => {
		for (const id of seen.order) if (!remembered.roles.has(id)) (remembered.order.push(id), remembered.roles.set(id, seen.roles.get(id)!));
		for (const block of seen.blocks) if (!remembered.blocks.some((known) => known.id === block.id)) remembered.blocks.push(block);
		remembered.removed = [...new Set([...remembered.removed, ...seen.removed])];
		remembered.edited = [...new Set([...remembered.edited, ...seen.edited])];
	};

	const work = () => {
		if (random() < 0.4) return toggleExtra();
		const content: any[] = [];
		if (random() < 0.6) content.push(signedThinking(`THINK-${seed}-${++noteCount}`));
		if (random() < 0.4) content.push(fauxText(`TEXT-${seed}-${++noteCount}`));
		content.push(readNull());
		if (random() < 0.7) content.push(readNull());
		if (random() < 0.4) content.push(readNull());
		return fauxAssistantMessage(content);
	};
	const observeCalls = () => fauxAssistantMessage([fauxToolCall("context_outline", { minTokens: 0 }), fauxToolCall("context_outline", { hidden: true, minTokens: 0 })]);

	const randomOperation = (seen: Observation): object => {
		const calls = seen.blocks.filter((block) => block.kind === "call").map((block) => block.id);
		const editableBlocks = seen.blocks.filter((block) => block.kind !== "call").map((block) => block.id);
		const kind = pick(["fold", "fold", "refold", "refold", "foldRange", "restore", "restore", "dropThinking", "block", "entry"]);
		// Return to an entry folded before and fold another of its calls, by an ID remembered from an older outline.
		const refoldable = remembered.blocks.filter((block) => block.kind === "call" && foldedEntries.has(block.id.split(".")[0]) && !foldedBlocks.has(block.id));
		if (kind === "refold" && refoldable.length > 0) return trackFold({ fold: pick(refoldable).id, note: note() });
		// Later calls in multi-call entries are where IDs from older outlines can drift; favor them.
		const laterCalls = calls.filter((id) => !id.endsWith(".c0"));
		if (kind === "fold" && calls.length > 0) return trackFold({ fold: laterCalls.length > 0 && random() < 0.6 ? pick(laterCalls) : pick(calls), note: note() });
		if (kind === "foldRange") {
			const start = Math.floor(random() * seen.order.length);
			const end = Math.min(seen.order.length - 1, start + Math.floor(random() * 6));
			return { foldRange: { from: seen.order[start], to: seen.order[end], note: note() } };
		}
		if (kind === "restore") {
			const pool = [...seen.removed, ...seen.edited];
			return { restore: pool.length > 0 && random() < 0.85 ? pick(pool) : pick(seen.order) };
		}
		if (kind === "dropThinking") {
			const except = editableBlocks.filter(() => random() < 0.2);
			return { dropThinking: { before: pick(seen.order), except } };
		}
		if (kind === "block" && editableBlocks.length > 0) return { id: pick(editableBlocks), replacement: random() < 0.5 ? null : note() };
		return { id: pick(seen.order), replacement: random() < 0.5 ? null : note() };
	};

	return (messages) => {
		recordContext(messages);
		switch (next) {
			case "start":
				// Every run then has at least one mid-turn system entry; work() toggles again at random.
				next = "observe";
				return toggleExtra();
			case "observe":
				next = "act";
				return observeCalls();
			case "act": {
				const current = observe(messages);
				remember(current);
				const operations = Array.from({ length: 1 + Math.floor(random() * 3) }, () => randomOperation(random() < 0.3 ? remembered : current));
				actCount += 1;
				next = "after-act";
				return fauxAssistantMessage(fauxToolCall("edit_context", { operations, ...(random() < 0.3 ? { dryRun: true } : {}) }));
			}
			case "after-act": {
				const plan = (messages.findLast((message) => message.role === "toolResult").content[0].text as string).match(/"apply": "(plan-\d+)"/);
				if (plan && random() < 0.6) return fauxAssistantMessage(fauxToolCall("edit_context", { apply: plan[1] }));
				const done = actCount >= acts;
				if (random() < 0.35) {
					next = done ? "final-observe" : "observe";
					return work();
				}
				next = done ? "restore-all" : "act";
				return observeCalls();
			}
			case "final-observe":
				next = "restore-all";
				return observeCalls();
			case "restore-all": {
				const seen = observe(messages);
				const ids = [...new Set([...seen.removed, ...seen.edited])];
				next = "finish";
				if (ids.length === 0) return work();
				return fauxAssistantMessage(fauxToolCall("edit_context", { operations: ids.map((id) => ({ restore: id })) }));
			}
			case "finish":
				return fauxAssistantMessage("done");
		}
	};
}

const outline = () => fauxAssistantMessage(fauxToolCall("context_outline", { minTokens: 0 }));

/** A provider count for one step's message only, as if the context had grown that large by then; it overrides $SCRIPTED_MODEL_PROMPT_TOKENS. */
let stepPromptTokens: number | undefined;
const atPromptTokens = (tokens: number, message: ReturnType<typeof fauxAssistantMessage>) => ((stepPromptTokens = tokens), message);

const record: ScriptStep = (messages) => {
	recordContext(messages);
	return fauxAssistantMessage("done");
};

/** IDs a system-entry script reads from an outline that a later step's edit folds away. */
const systemEntryIds: { third?: string; user?: string; end?: string } = {};

const scripts: Record<string, ScriptStep[]> = {
	"pirate-first-request": [
		outline,
		(messages) => {
			const id = outlineId(lastToolResultText(messages), "user", "ORIGINAL-REQUEST");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id, replacement: "Arr, PIRATE-REQUEST, matey" }] }));
		},
		record,
	],
	"outline-then-dry-run": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), fauxToolCall("context_outline", { minTokens: 0 }), fauxToolCall("context_outline", { minTokens: 0 })]),
		outline,
		(messages) => {
			const id = outlineId(lastToolResultText(messages), "user", "ORIGINAL-REQUEST");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id, replacement: "short" }], dryRun: true }));
		},
		record,
	],
	"dry-run-then-apply": [
		outline,
		(messages) => {
			const id = outlineId(lastToolResultText(messages), "user", "ORIGINAL-REQUEST");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id, replacement: "APPLIED-LATER" }], dryRun: true }));
		},
		(messages) => {
			recordContext(messages);
			const planId = lastToolResultText(messages).match(/plan-\d+/)![0];
			return fauxAssistantMessage(fauxToolCall("edit_context", { apply: planId }));
		},
		record,
	],
	"dry-run-breakdown": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), fauxToolCall("context_outline", { minTokens: 0 })]),
		outline,
		(messages) => {
			const [first] = assistantEntryIds(lastToolResultText(messages));
			const latest = assistantEntryIds(lastToolResultText(messages)).at(-1)!;
			return fauxAssistantMessage(
				fauxToolCall("edit_context", { operations: [{ fold: `${first}.c0`, note: "n" }, { dropThinking: { before: latest } }], dryRun: true }),
			);
		},
		record,
	],
	"drop-thinking": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), readNull()]),
		() => fauxAssistantMessage([signedThinking("THINK-B"), readNull()]),
		() => fauxAssistantMessage([signedThinking("THINK-C"), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const [first, second, third] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ dropThinking: { before: third, except: [second] } }] }));
		},
		record,
	],
	"fold-call": [
		outline,
		(messages) => {
			const [first] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${first}.c0`, note: "FOLDED-NOTE" }] }));
		},
		record,
	],
	"replace-thinking-block": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const [first] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id: `${first}.t0`, replacement: "SHORT-NOTE" }] }));
		},
		record,
	],
	"stable-block-ids": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), fauxToolCall("context_outline", { minTokens: 0 }), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const [first] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${first}.c0`, note: "FOLD-A" }] }));
		},
		(messages) => {
			// Reuse the ID from the old outline instead of reading a new one.
			const oldOutline = messages.find((message) => message.role === "toolResult").content[0].text;
			const [first] = assistantEntryIds(oldOutline);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${first}.c1`, note: "FOLD-B" }] }));
		},
		outline,
		record,
	],
	"fold-then-restore": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const [first] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${first}.c0`, note: "FOLD-A" }] }));
		},
		() => fauxAssistantMessage(fauxToolCall("context_outline", { hidden: true })),
		(messages) => {
			recordContext(messages);
			// The fold removed the outline it read, so take the entry ID from its own earlier fold call.
			const foldCall = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.arguments?.operations?.[0]?.fold);
			const first = foldCall.arguments.operations[0].fold.split(".")[0];
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: first }] }));
		},
		outline,
		record,
	],
	"restore-unedited": [
		outline,
		(messages) => {
			const id = outlineId(lastToolResultText(messages), "user", "ORIGINAL-REQUEST");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: id }] }));
		},
		record,
	],
	"auto-fold-outlines": [
		outline,
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const ids = assistantEntryIds(lastToolResultText(messages));
			// ids: [early outline, read, late outline]; fold the read, which sits between the two outlines.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${ids[1]}.c0`, note: "READ-NOTE" }] }));
		},
		(messages) => {
			recordContext(messages);
			const restore = { restore: lastToolResultText(messages).match(/Also folds .*?after the earliest change \((\w+)\.c0/)![1] };
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [restore] }));
		},
		record,
	],
	"fold-range": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const ids = assistantEntryIds(lastToolResultText(messages));
			const secondReadResult = lastToolResultText(messages).split("\n").filter((line) => /^    - \S+ result/.test(line))[1].trim().split(" ")[1];
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: ids[0], to: secondReadResult, note: "index", summary: "RANGE-NOTE" } }] }));
		},
		record,
	],
	"fold-range-splits-exchange": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const ids = assistantEntryIds(lastToolResultText(messages));
			// Ends at the second read's call, leaving its result outside the range.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: ids[0], to: ids[1], note: "RANGE-NOTE" } }] }));
		},
		record,
	],
	"user-outline-gaps": [
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const broad = lastToolResultText(messages);
			const user = outlineId(broad, "user", "Start of paste");
			const [read] = assistantEntryIds(broad);
			return fauxAssistantMessage([
				fauxToolCall("context_outline", { from: user, to: user }),
				fauxToolCall("context_outline", { from: user, to: read, minTokens: 0 }),
				fauxToolCall("context_read", JSON.parse(broad.match(/context_read (\{[^\n]+?\})\]/)?.[1] ?? JSON.stringify({ id: user }))),
			]);
		},
		record,
	],
	"context-read-short": [
		outline,
		(messages) => fauxAssistantMessage(fauxToolCall("context_read", { id: outlineId(lastToolResultText(messages), "user", "") })),
		record,
	],
	// A1 reads a file; then the agent reads the user message: one refused call per invalid target or offset, a removed entry, and every page from the start.
	"context-read-pages": [
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const text = lastToolResultText(messages);
			const user = outlineId(text, "user", "");
			const [read] = assistantEntryIds(text);
			return fauxAssistantMessage([
				fauxToolCall("context_read", { id: user, offset: 100_000_000 }),
				fauxToolCall("context_read", { id: user, offset: -1 }),
				fauxToolCall("context_read", { id: user, offset: 1.5 }),
				fauxToolCall("context_read", { id: read }),
				fauxToolCall("context_read", { id: resultIdOfCall(text, `${read}.c0`) }),
				fauxToolCall("context_read", { id: "0000beef" }),
			]);
		},
		(messages) => {
			const text = messages.find((message) => message.role === "toolResult" && message.toolName === "context_outline").content[0].text as string;
			const [read] = assistantEntryIds(text);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: read, to: resultIdOfCall(text, `${read}.c0`), note: "RANGE-NOTE" } }] }));
		},
		(messages) => {
			// The fold also folded the outline, so take the IDs from the agent's own calls.
			const calls = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).filter((block) => block.type === "toolCall");
			const range = calls.find((block) => block.name === "edit_context").arguments.operations[0].foldRange;
			return fauxAssistantMessage([
				fauxToolCall("context_read", { id: range.to }),
				fauxToolCall("context_read", { id: calls.find((block) => block.name === "context_read").arguments.id }),
			]);
		},
		...Array.from({ length: 4 }, (): ScriptStep => (messages) => {
			const page = lastToolResultText(messages);
			const next = page.match(/^Next offset: (\d+)$/m);
			if (!next) return record(messages, undefined);
			return fauxAssistantMessage(fauxToolCall("context_read", { id: page.match(/^Message (\S+) /)![1], offset: Number(next[1]) }));
		}),
		record,
	],
	// O1 outlines, E reads the user message, A3 reads a file, L reads the user message again; then the agent folds A3's read,
	// so L's read sits after the earliest change and E's before it. Restore L via the receipt.
	"context-read-folds": [
		outline,
		(messages) => fauxAssistantMessage(fauxToolCall("context_read", { id: outlineId(lastToolResultText(messages), "user", "") })),
		() => fauxAssistantMessage(readNull()),
		(messages) => {
			const text = messages.find((message) => message.role === "toolResult" && message.toolName === "context_outline").content[0].text as string;
			return fauxAssistantMessage(fauxToolCall("context_read", { id: outlineId(text, "user", ""), offset: 5 }));
		},
		outline,
		(messages) => {
			const [, , read] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${read}.c0`, note: "READ-NOTE" }] }));
		},
		(messages) => {
			recordContext(messages);
			const restore = lastToolResultText(messages).match(/Also folds .*?after the earliest change \(\w+\.c0, (\w+)\.c0/)![1];
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore }] }));
		},
		record,
	],
	"default-outline": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), readNull()]),
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(fauxToolCall("context_outline", {})),
		record,
	],
	// Read A (signed thinking, ~1.0k est.) and read B are small; one entry asks for five outlines at once,
	// then a default-threshold stretch over the run's bounds.
	"small-entry-totals": [
		() => fauxAssistantMessage([signedThinking("THINK-A"), readNull()]),
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage([
			fauxToolCall("context_outline", {}),
			fauxToolCall("context_outline", { minTokens: 500 }),
			fauxToolCall("context_outline", { minTokens: 1 }),
			fauxToolCall("context_outline", { minTokens: 0 }),
			fauxToolCall("context_outline", { minTokens: 1_000_000 }),
		]),
		(messages) => {
			recordContext(messages);
			const defaultOutline = messages.filter((message) => message.role === "toolResult").at(-5).content[0].text as string;
			const [, from, to] = defaultOutline.match(/^- … \d+ entries (\S+) → (\S+),/m)!;
			return fauxAssistantMessage(fauxToolCall("context_outline", { from, to }));
		},
		record,
	],
	"outline-stretch": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage([signedThinking("THINK-C"), readNull()]),
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(fauxToolCall("context_outline", { minTokens: 500 })),
		(messages) => {
			recordContext(messages);
			const [, from, to] = lastToolResultText(messages).match(/^- … \d+ entries (\S+) → (\S+),/m)!;
			return fauxAssistantMessage(fauxToolCall("context_outline", { from, to, minTokens: 0 }));
		},
		(messages) => {
			recordContext(messages);
			const collapsedOutline = messages.filter((message) => message.role === "toolResult").at(-2).content[0].text as string;
			const [, readD] = [...collapsedOutline.matchAll(/^- … \d+ entries (\S+) → /gm)].at(-1)!;
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readD}.c0`, note: "D-NOTE" }] }));
		},
		record,
	],
	"outline-stretch-refusals": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const [readA, readB] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage([
				fauxToolCall("context_outline", { from: readB, to: readA }),
				fauxToolCall("context_outline", { from: `${readA}.c0`, to: readB }),
			]);
		},
		record,
	],
	// A1 turns the extra tool on and A3 turns it off, so a system entry follows R1 and R3; A4 outlines.
	"system-entry-folds-refused": [
		toggleExtra,
		() => fauxAssistantMessage(readNull()),
		toggleExtra,
		outline,
		(messages) => {
			const outlineText = lastToolResultText(messages);
			const [first, , third] = assistantEntryIds(outlineText);
			systemEntryIds.third = third;
			const end = resultIdOfCall(outlineText, `${third}.c0`);
			systemEntryIds.end = end;
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: first, to: end, note: "index", summary: "RANGE-NOTE" } }], dryRun: true }));
		},
		(messages) => {
			recordContext(messages);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: systemEntryIds.third, to: systemEntryIds.end, note: "index", summary: "FOLD-NOTE" } }] }));
		},
		record,
	],
	"system-entry-folds-valid": [
		toggleExtra,
		() => fauxAssistantMessage(readNull()),
		toggleExtra,
		outline,
		(messages) => {
			const outlineText = lastToolResultText(messages);
			const [, second, third] = assistantEntryIds(outlineText);
			systemEntryIds.user = outlineId(outlineText, "user", "ORIGINAL-REQUEST");
			systemEntryIds.end = resultIdOfCall(outlineText, `${third}.c0`);
			// The read's result is followed by an assistant message, not a system entry, so its note may sit between two assistants.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${second}.c0`, note: "READ-NOTE" }] }));
		},
		(messages) => {
			recordContext(messages);
			// Starting at the user message makes it the note's holder, so the system entries after the range follow a user message.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ foldRange: { from: systemEntryIds.user, to: systemEntryIds.end, note: "index", summary: "RANGE-NOTE" } }] }));
		},
		record,
	],
	// A1 reads; A2 outlines, and an event turns a tool on after its result; A3 folds the read. The fold's batch would also
	// fold A2's outline, which would leave A2's interim text, then the system entry, then the next assistant message.
	"automatic-fold-before-system-entry": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage([fauxText("interim"), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const [read] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${read}.c0`, note: "READ-NOTE" }] }));
		},
		record,
	],
	// The same, with two outline calls in one message and the system entry after both results: folding either alone leaves
	// the other result between the outline's entry and the system entry, folding both does not.
	"automatic-folds-of-one-entry-before-system-entry": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage([fauxText("interim"), fauxToolCall("context_outline", { minTokens: 0 }), fauxToolCall("context_outline", { hidden: true })]),
		(messages) => {
			const outlineText = messages.filter((message) => message.role === "toolResult").at(-2).content[0].text as string;
			const [read] = assistantEntryIds(outlineText);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${read}.c0`, note: "READ-NOTE" }] }));
		},
		record,
	],
	"outline-trail": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const [readA] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readA}.c0`, note: "A-NOTE" }] }));
		},
		outline,
		(messages) => {
			const [readB] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readB}.c0`, note: "B-NOTE" }] }));
		},
		(messages) => {
			recordContext(messages);
			const restore = { restore: lastToolResultText(messages).match(/Also folds .*?after the earliest change \((\w+)\.c0/)![1] };
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [restore] }));
		},
		(messages) => {
			recordContext(messages);
			const foldA = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.arguments?.operations?.[0]?.note === "A-NOTE");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: foldA.arguments.operations[0].fold.split(".")[0] }] }));
		},
		record,
	],
	"expensive-restore": [
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const [readA] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readA}.c0`, note: "A-NOTE" }] }));
		},
		// About 25k estimated tokens after the restore point.
		() => fauxAssistantMessage([fauxText("x".repeat(100_000)), readNull()]),
		(messages) => {
			const foldA = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.arguments?.operations?.[0]?.note === "A-NOTE");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: foldA.arguments.operations[0].fold.split(".")[0] }] }));
		},
		record,
	],
	"restore-and-auto-fold-same-entry": [
		() => fauxAssistantMessage(readNull()),
		() => fauxAssistantMessage([fauxToolCall("context_outline", { minTokens: 0 }), fauxToolCall("context_outline", { hidden: true })]),
		(messages) => {
			const ids = assistantEntryIds(messages.filter((message) => message.role === "toolResult").at(-2).content[0].text);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${ids[1]}.c1`, note: "FOLD-OUTLINE-C1" }] }));
		},
		(messages) => {
			const fold = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.arguments?.operations?.[0]?.note === "FOLD-OUTLINE-C1");
			const outlineEntry = fold.arguments.operations[0].fold.split(".")[0];
			const outlineText = messages.find((message) => message.role === "toolResult" && /^\d+ entries shown/.test(message.content[0].text)).content[0].text;
			const [readA] = assistantEntryIds(outlineText);
			// The read comes first, so the batch's earliest change is before the two-call outline entry it restores.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readA}.c0`, note: "FOLD-A" }, { restore: outlineEntry }] }));
		},
		record,
	],
	"ordered-operations": [
		() => fauxAssistantMessage([readNull(), readNull()]),
		outline,
		(messages) => {
			const [reads] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${reads}.c0`, note: "N1" }] }));
		},
		(messages) => {
			const fold = messages.flatMap((message) => (message.role === "assistant" ? message.content : [])).find((block) => block.arguments?.operations?.[0]?.note === "N1");
			const reads = fold.arguments.operations[0].fold.split(".")[0];
			// Restore the entry, then fold its second call: the fold must see the restored entry, not the starting one.
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: reads }, { fold: `${reads}.c1`, note: "N2" }] }));
		},
		record,
	],
	"restore-result-brings-call": [
		() => fauxAssistantMessage(readNull()),
		outline,
		(messages) => {
			const [readA] = assistantEntryIds(lastToolResultText(messages));
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${readA}.c0`, note: "FOLD-A" }] }));
		},
		() => fauxAssistantMessage(fauxToolCall("context_outline", { hidden: true, minTokens: 0 })),
		(messages) => {
			const resultId = lastToolResultText(messages).match(/^  - ([0-9a-f]{8}) result/m)![1];
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ restore: resultId }] }));
		},
		record,
	],
	"orphan-tool-results": [
		outline,
		(messages) => {
			const id = outlineId(lastToolResultText(messages), "assistant", "");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id, replacement: null }] }));
		},
		record,
	],
	"record-tool-descriptions": [
		(messages) => {
			const tools = messages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []) : []));
			appendFileSync(logPath, JSON.stringify(tools.map(({ name, description, parameters }) => ({ name, description, parameters }))) + "\n");
			return fauxAssistantMessage("done");
		},
	],
	"cross-model-estimates": [
		() => fauxAssistantMessage([signedThinking("THINK-OWN"), fauxToolCall("context_outline", { minTokens: 0 })]),
		(messages) => {
			const outlineText = lastToolResultText(messages);
			const latest = assistantEntryIds(outlineText).at(-1)!;
			// A second operation makes the dry run report what dropThinking frees on its own.
			const firstUser = outlineId(outlineText, "user", "Question 1:");
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ dropThinking: { before: latest } }, { id: firstUser, replacement: "Q1" }], dryRun: true }));
		},
		record,
	],
	"outline-guard": [() => fauxAssistantMessage(fauxToolCall("context_outline", {})), record],
	// A Code Mode script that only holds the outline as a value, and one that prints it into its output.
	"outline-guard-codemode-value": [
		() => fauxAssistantMessage(fauxToolCall("codemode", { code: 'const outline = await tools.context_outline({});\nreturn "VALUE-ONLY: " + outline.length;' })),
		record,
	],
	"outline-guard-codemode-print": [
		() => fauxAssistantMessage(fauxToolCall("codemode", { code: 'console.log(await tools.context_outline({}));\nreturn "PRINTED";' })),
		record,
	],
	// The advised workflow: the outline goes to a file and only a word is printed.
	"outline-guard-codemode-write": [
		() => fauxAssistantMessage(fauxToolCall("codemode", { code: 'await tools.write({ path: "outline.txt", content: await tools.context_outline({}) });\nreturn "WROTE";' })),
		record,
	],
	"outline-guard-codemode-partial": [
		() => fauxAssistantMessage(fauxToolCall("codemode", { code: 'const outline = await tools.context_outline({});\nreturn outline.split("\\n")[0];' })),
		record,
	],
	// A read, then three outlines: one shown, one the guard refuses (at 950k) and one that fails; folding the read auto-folds all three.
	// Their notes are then shown on their folds, the one place an agent sees them.
	"auto-fold-refused-outline": [
		() => fauxAssistantMessage(readNull()),
		outline,
		() => atPromptTokens(950_000, fauxAssistantMessage(fauxToolCall("context_outline", {}))),
		() => fauxAssistantMessage(fauxToolCall("context_outline", { from: "nowhere" })),
		(messages) => {
			const shown = messages.find((message) => message.role === "toolResult" && message.toolName === "context_outline" && !message.isError);
			const [read] = assistantEntryIds(shown.content[0].text);
			return fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ fold: `${read}.c0`, note: "READ-NOTE" }] }));
		},
		() => fauxAssistantMessage(fauxToolCall("context_outline", { hidden: true, minTokens: 0 })),
		record,
	],
	"read-rounds": [...Array.from({ length: 4 }, () => () => fauxAssistantMessage(readNull())), record],
	"edit-then-read-rounds": [
		outline,
		(messages) => fauxAssistantMessage(fauxToolCall("edit_context", { operations: [{ id: outlineId(lastToolResultText(messages), "user", ""), replacement: "SHORTER" }] })),
		...Array.from({ length: 4 }, () => () => fauxAssistantMessage(readNull())),
		record,
	],
	// One outline for each set of arguments in $SCRIPTED_MODEL_OUTLINES, all in one message.
	"outlines": [
		() => fauxAssistantMessage(JSON.parse(process.env.SCRIPTED_MODEL_OUTLINES!).map((args: Record<string, unknown>) => fauxToolCall("context_outline", args))),
		record,
	],
	// Results that carry no outline: a read and a script that never asks for one.
	"outline-guard-other-results": [
		() => fauxAssistantMessage([readNull(), fauxToolCall("codemode", { code: 'return "PLAIN";' })]),
		record,
	],
};

/** The faux provider estimates usage from characters; a script can instead report a fixed provider count, as a real provider would. */
const reportedPromptTokens = process.env.SCRIPTED_MODEL_PROMPT_TOKENS;

const monkeySeed = Number(process.env.SCRIPTED_MODEL_SEED ?? 0);
const monkeyActs = Number(process.env.SCRIPTED_MODEL_ACTS ?? 40);
/**
 * A plan script, from $SCRIPTED_MODEL_PLAN: "read" steps make reads; then one outline names them, and each {ops} step sends
 * edit_context with symbols resolved: @U is the user message, @A1… the reads in order, @R1… their results, @O the outline's entry. The symbol table
 * is saved to $SCRIPTED_MODEL_SYMBOLS, and a run that opens the same session later loads it instead of outlining again.
 * An {applyLastPlan} step applies the plan ID the previous step's dry run returned.
 */
function planSteps(plan: ("read" | { ops: object[]; dryRun?: boolean } | { applyLastPlan: true })[]): ScriptStep[] {
	const symbolsPath = process.env.SCRIPTED_MODEL_SYMBOLS!;
	const symbols: Record<string, string> = existsSync(symbolsPath) ? JSON.parse(readFileSync(symbolsPath, "utf8")) : {};
	const learnSymbols = (outlineText: string): void => {
		symbols.U = outlineId(outlineText, "user", "");
		// The outline's own entry is the last assistant; its result is still being made.
		const assistants = assistantEntryIds(outlineText);
		symbols.O = assistants.at(-1)!;
		assistants.slice(0, -1).forEach((id, index) => {
			symbols[`A${index + 1}`] = id;
			symbols[`R${index + 1}`] = resultIdOfCall(outlineText, `${id}.c0`);
		});
		writeFileSync(symbolsPath, JSON.stringify(symbols));
	};
	const resolve = (operations: object[]): object[] =>
		JSON.parse(JSON.stringify(operations), (_key, value) => (typeof value === "string" ? value.replace(/@([AR]\d+|U|O)/g, (_match, symbol) => symbols[symbol] ?? `@${symbol}`) : value));
	const reads = plan.filter((step) => step === "read").map(() => () => fauxAssistantMessage(readNull()));
	const editSteps: ScriptStep[] = plan.flatMap((step) => (step === "read" ? [] : [step])).map((step, index) => (messages) => {
		if (index === 0 && symbols.U === undefined) learnSymbols(lastToolResultText(messages));
		else recordContext(messages);
		if ("applyLastPlan" in step) {
			const planId = lastToolResultText(messages).match(/"apply": "(plan-\d+)"/)?.[1];
			return planId ? fauxAssistantMessage(fauxToolCall("edit_context", { apply: planId })) : fauxAssistantMessage("NO-PLAN-TO-APPLY");
		}
		return fauxAssistantMessage(fauxToolCall("edit_context", { operations: resolve(step.ops), ...(step.dryRun ? { dryRun: true } : {}) }));
	});
	const outlineFirst = symbols.U === undefined ? [() => fauxAssistantMessage(fauxToolCall("context_outline", { minTokens: 0 }))] : [];
	return [...reads, ...outlineFirst, ...editSteps, record];
}
if (scriptName === "plan") scripts.plan = planSteps(JSON.parse(process.env.SCRIPTED_MODEL_PLAN!));

if (scriptName === "monkey") {
	const step = createMonkey(monkeySeed, monkeyActs);
	scripts.monkey = Array.from({ length: monkeyActs * 6 + 20 }, () => step);
}

export default function (pi: ExtensionAPI): void {
	pi.registerTool({
		name: "toggle_extra",
		label: "Toggle extra",
		description: "Turn the extra tool on or off.",
		parameters: Type.Object({}),
		async execute() {
			const active = pi.getActiveTools();
			pi.setActiveTools(active.includes("extra") ? active.filter((name) => name !== "extra") : [...active, "extra"]);
			return { content: [{ type: "text" as const, text: "toggled" }], details: {} };
		},
	});
	pi.registerTool({
		name: "extra",
		label: "Extra",
		description: "An extra tool that is off at the start.",
		parameters: Type.Object({}),
		async execute() {
			return { content: [{ type: "text" as const, text: "extra" }], details: {} };
		},
	});
	pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "extra")));
	// With $SCRIPTED_MODEL_TOOLS_ON_OUTLINE, each outline's result turns the extra tool on or off ("on": only on) from an event,
	// as another extension might: Pi then records a system entry after that result, with no tool-changing call in the outline's message.
	if (process.env.SCRIPTED_MODEL_TOOLS_ON_OUTLINE) {
		pi.on("tool_result", (event) => {
			if (event.toolName !== "context_outline") return;
			const active = pi.getActiveTools();
			const off = active.includes("extra") && process.env.SCRIPTED_MODEL_TOOLS_ON_OUTLINE !== "on";
			pi.setActiveTools(off ? active.filter((name) => name !== "extra") : [...new Set([...active, "extra"])]);
		});
	}
	pi.on("message_end", (event) => {
		if (event.message.role !== "assistant") return;
		const tokens = stepPromptTokens ?? reportedPromptTokens;
		stepPromptTokens = undefined;
		if (tokens === undefined) return;
		const usage = { ...event.message.usage, input: 0, cacheRead: Number(tokens), cacheWrite: 0 };
		return { message: { ...event.message, usage: { ...usage, totalTokens: usage.cacheRead + usage.output } } };
	});
	// A script can pose as another provider's model, "provider/api/id", to be the same model as stored assistant messages.
	const [provider, api, modelId] = (process.env.SCRIPTED_MODEL_IDENTITY ?? "scripted/scripted/agent").split("/");
	const contextWindow = Number(process.env.SCRIPTED_MODEL_CONTEXT_WINDOW ?? 1_000_000);
	const faux = fauxProvider({ provider, api, models: [{ id: modelId, contextWindow }] });
	faux.setResponses(scripts[scriptName].map((step) => (context: any) => step(context.messages, context)));
	pi.registerProvider(faux.provider);
}
