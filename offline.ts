// Edits the session file of a stopped Pi: reads its history, compiles a batch with edit_context's compiler, and appends the result.
// Nothing here is part of the extension; skills/fit-context/offline-command.ts gives it a command line.
import { spawnSync } from "node:child_process";
import { constants, existsSync, fstatSync, fsyncSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { estimateTokens, getAgentDir, sessionEntryToContextMessages, SessionManager, type SessionEntry, type SessionHeader, type SessionProjection } from "@earendil-works/pi-coding-agent";
import { asBlocks, compileOperations, isEditable, originalContent, stableBlockIds, validateProjection, visibleEntries, type Block, type Operation } from "./compile.ts";

type Session = { path: string; size: number; header: SessionHeader; entries: SessionEntry[] };
/** `leaf` is the last entry the batch's author had read. */
type Batch = { leaf: string; mergeSystemMessages?: boolean; operations?: Operation[] };
type Change = { records: SessionEntry[]; base: SessionProjection; projection: SessionProjection; effects: string[] };
export type Holder = { pid: number; name: string };

const BATCH_SHAPE = '{"leaf": ID, "mergeSystemMessages"?: true, "operations"?: [...]}';
/** How long a Pi can take from reading its session to opening the file for good, when its extensions have loaded. */
const LATE_START_SECONDS = 10;
/** The model reads this where an ordinary compaction has its summary. */
const MERGE_SUMMARY = "(Nothing is summarized here. This point only merged the session's system messages into one; the conversation follows.)";

/** The session file at a path, or the one in Pi's session folder whose ID starts with the reference. */
export function findSession(reference: string): string {
	if (existsSync(reference)) return realpathSync(reference);
	const directory = join(getAgentDir(), "sessions");
	const files = existsSync(directory) ? readdirSync(directory, { recursive: true, encoding: "utf8" }) : [];
	const matches = files.filter((file) => file.endsWith(".jsonl") && basename(file).split("_").at(-1)!.startsWith(reference));
	if (matches.length === 0) throw new Error(`No file at ${reference}, and no session in ${directory} whose ID starts with it`);
	if (matches.length > 1) throw new Error(`${matches.length} sessions have an ID that starts with ${reference}. Give more of the ID, or the file's path`);
	return realpathSync(join(directory, matches[0]));
}

/** Pi's own loader can write to the file it reads, to complete its last line or to upgrade it. This one only reads. */
function load(path: string): Session {
	const bytes = readFileSync(path);
	const records: unknown[] = [];
	let start = 0;
	for (let end = bytes.indexOf(10); end >= 0; end = bytes.indexOf(10, start)) {
		// Pi skips empty records and lines that aren't JSON, such as one a crash cut short.
		try {
			const record: unknown = JSON.parse(bytes.toString("utf8", start, end));
			if (record) records.push(record);
		} catch {}
		start = end + 1;
	}
	if (start < bytes.length) throw new Error(`${path} ends in the middle of a line. If a Pi has the session open, wait and try again. If an apply was interrupted and no turn was taken since, undo it with the truncate command it printed. Otherwise opening the session in Pi repairs the line`);
	const [header, ...entries] = records as [SessionHeader, ...SessionEntry[]];
	if (header?.type !== "session" || header.version !== 3) throw new Error(`${path} is not a version 3 Pi session`);
	if (entries.some(({ type }) => (type as string) === "session")) throw new Error(`${path} has more than one session header`);
	return { path, size: bytes.length, header, entries };
}

function managerOf({ header, entries }: Session): SessionManager {
	return SessionManager.inMemory(header.cwd, undefined, [header, ...entries]);
}

/** Other processes that have the file open. Every Pi with Self Edit has its session's file open. */
export function holdersOf(path: string): Holder[] {
	if (process.platform === "win32") throw new Error("On Windows, there is no way to check that no Pi has the session open");
	const { error, status, stdout, stderr } = spawnSync("lsof", ["-w", "-Fpc", "--", path], { encoding: "utf8" });
	const holders = [...(stdout ?? "").matchAll(/^p(\d+)\nc(.*)$/gm)].map(([, pid, name]) => ({ pid: Number(pid), name }));
	// "Nobody" is exit code 1 without a word. lsof also exits with 1 when it fails, but then it says why.
	if (error || stderr.trim() || (holders.length === 0 && status !== 1)) throw new Error(`lsof could not check who has ${path} open: ${error?.message ?? (stderr.trim() || `exit code ${status}`)}`);
	return holders.filter(({ pid }) => pid !== process.pid);
}

/** @example named([{ pid: 12, name: "pi" }, { pid: 34, name: "tail" }]) === "12 (pi), 34 (tail)" */
function named(holders: Holder[]): string {
	return holders.map(({ pid, name }) => `${pid} (${name})`).join(", ");
}

function readBatch(path: string): Batch {
	const batch = JSON.parse(readFileSync(path, "utf8"));
	const valid = typeof batch?.leaf === "string"
		&& Object.keys(batch).every((key) => ["leaf", "mergeSystemMessages", "operations"].includes(key))
		&& ["undefined", "boolean"].includes(typeof batch.mergeSystemMessages)
		&& (batch.operations === undefined || Array.isArray(batch.operations));
	if (!valid) throw new Error(`${path} is not a batch: expected ${BATCH_SHAPE}`);
	return batch;
}

/** Pi's compaction writes one system message with the current prompt and tools, and drops the earlier ones. Repeating the latest compaction changes nothing else. */
function mergeSystemMessages(manager: SessionManager): void {
	const base = manager.buildSessionProjection();
	if (base.messages.filter(({ role }) => role === "system").length < 2) return;
	const branch = manager.getBranch();
	const latest = branch.findLast((entry) => entry.type === "compaction");
	if (latest) manager.appendCompaction(latest.summary, latest.firstKeptEntryId, latest.tokensBefore, latest.details, latest.fromHook);
	else manager.appendCompaction(MERGE_SUMMARY, branch[0].id, tokensOf(base));
	const conversation = ({ messages }: SessionProjection) => messages.filter(({ role }) => role !== "system" && role !== "compactionSummary");
	if (!isDeepStrictEqual(conversation(base), conversation(manager.buildSessionProjection()))) throw new Error("Merging the system messages would change the conversation");
}

/** The records the batch adds to the session, and the window they give. Throws, naming the operation or entry at fault. */
function compile(session: Session, batch: Batch): Change {
	const manager = managerOf(session);
	const branch = manager.getBranch();
	const leaf = branch.findIndex(({ id }) => id === batch.leaf);
	if (leaf < 0) throw new Error(`The batch was made after entry ${batch.leaf}, which is not on this session's active branch`);
	const newer = branch.slice(leaf + 1).find(({ type }) => type === "context_edit" || type === "compaction");
	if (newer) throw new Error(`The window was edited after the batch was made (${newer.type} ${newer.id}). Read the session again and make the batch from that`);
	const base = manager.buildSessionProjection();
	const effects: string[] = [];
	const drafts = batch.operations?.length ? compileOperations(base, batch.operations, { effects, latestIsRunning: false }) : [];
	if (batch.mergeSystemMessages) mergeSystemMessages(manager);
	for (const draft of drafts) {
		if (draft.type === "context_edit") manager.appendContextEdit(draft.targetId, draft.replacement);
		else manager.appendCustomEntry(draft.customType, draft.data);
	}
	const records = manager.getEntries().slice(session.entries.length);
	if (records.length === 0) throw new Error("Nothing to apply: the batch leaves the window as it is");
	const projection = manager.buildSessionProjection();
	validateProjection(base, projection);
	return { records, base, projection, effects };
}

function tokensOf({ messages }: SessionProjection): number {
	return messages.reduce((total, message) => total + estimateTokens(message), 0);
}

/** @example thousands(414_000) === "~414.0k" */
function thousands(tokens: number): string {
	return `~${(tokens / 1000).toFixed(1)}k`;
}

/** What a reader needs of each block; thinking and images are named, not copied. */
function withIds(ids: string[], blocks: Block[]): object[] {
	return blocks.map(({ type, text, id, name, arguments: input }, index) => {
		if (type === "text") return { block: ids[index], type, text };
		if (type === "toolCall") return { block: ids[index], type, id, name, arguments: input };
		return { block: ids[index], type };
	});
}

/** One row per message: what it is, whether the window has it, its blocks by ID, and its original when an edit changed it. */
function historyOf(entries: SessionEntry[], projection: SessionProjection): object[] {
	const projected = new Map(projection.entries.map((entry) => [entry.sourceEntry.id, entry]));
	const removed = new Map(projection.entries.flatMap(({ sourceEntry }) => (sourceEntry.type === "context_edit" ? [[sourceEntry.targetId, sourceEntry.replacement === null] as const] : [])));
	return entries.flatMap((entry, index): object[] => {
		const stored = sessionEntryToContextMessages(entry).at(-1);
		if (!stored) return [];
		const current = projected.get(entry.id)?.messages.at(-1);
		const { role, toolName: tool, stopReason, summary, command, output } = stored as unknown as Record<string, unknown>;
		const failed = stopReason === "error" || stopReason === "aborted" ? { stopReason } : {};
		const head = { n: index + 1, id: entry.id, time: entry.timestamp, role, tool, ...failed };
		if (!isEditable(entry)) return [{ ...head, state: current ? "visible" : "compacted", editable: false, summary, command, output }];
		const blocks = asBlocks(originalContent(entry));
		const original = withIds(stableBlockIds(entry.id, blocks, blocks), blocks);
		if (!current) return [{ ...head, state: removed.get(entry.id) ? "removed" : "compacted", original }];
		const now = asBlocks((current as { content: unknown }).content);
		const content = withIds(stableBlockIds(entry.id, blocks, now), now);
		const visible = { ...head, tokens: estimateTokens(current), content };
		return [isDeepStrictEqual(now, blocks) ? { ...visible, state: "visible" } : { ...visible, state: "replaced", original }];
	});
}

/** Not console.log, which Pi sends to stderr in print mode. Pi's stdout can be non-blocking, so a slow reader needs waiting for. */
function print(file: 1 | 2, text: string): void {
	const bytes = Buffer.from(`${text}\n`);
	for (let done = 0; done < bytes.length;) {
		try { done += writeSync(file, bytes, done); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EAGAIN") throw error;
			sleep(0.001);
		}
	}
}

function sleep(seconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, seconds * 1000);
}

/** The rows go to stdout as JSON Lines, and what they are to stderr. */
function show(rows: object[], summary: string): void {
	for (const row of rows) print(1, JSON.stringify(row));
	print(2, summary);
}

export function read(path: string): void {
	const manager = managerOf(load(path));
	const projection = manager.buildSessionProjection();
	show(historyOf(manager.getBranch(), projection), `The history of ${manager.getSessionId()}, window ${thousands(tokensOf(projection))} est. Leaf: ${manager.getLeafId()}`);
}

export function check(path: string, batchPath: string): void {
	const { records, base, projection, effects } = compile(load(path), readBatch(batchPath));
	const implied = effects.length === 0 ? "" : `\nImplied effects: ${effects.join("; ")}.`;
	show(historyOf(visibleEntries(projection).map(({ sourceEntry }) => sourceEntry), projection), `Accepted, nothing written to the session. ${records.length} records would be added; window ${thousands(tokensOf(base))} → ${thousands(tokensOf(projection))} est.${implied}`);
}

type ApplyOptions = { holders?: typeof holdersOf; waitSeconds?: number; say?: (text: string) => void };

/** Append the batch and check that it is in place. It changes no earlier byte, so cutting the file back to its old size undoes it. Tests replace the options. */
export function apply(path: string, batchPath: string, { holders = holdersOf, waitSeconds = LATE_START_SECONDS, say = (text) => print(1, text) }: ApplyOptions = {}): void {
	const session = load(path);
	const { records, base, projection } = compile(session, readBatch(batchPath));
	const bytes = Buffer.from(records.map((record) => `${JSON.stringify(record)}\n`).join(""));
	const found = holders(path);
	if (found.length > 0) throw new Error(`Nothing written: process ${named(found)} has this session open. Stop it first`);
	// Not "a", which would create a file that is gone.
	const file = openSync(path, constants.O_WRONLY | constants.O_APPEND);
	if (fstatSync(file).size !== session.size) throw new Error("Nothing written: the session changed while the batch was being checked. Something still writes to it");
	// Before the write, for an interruption, but after the last refusal: what made us refuse may be a turn, and undoing would cut it off.
	say(`Adding ${records.length} records to ${path}. Window ${thousands(tokensOf(base))} → ${thousands(tokensOf(projection))} est.\nTo undo this, also after an interruption, stop any Pi that has the session. If the session has newer turns by then, don't undo: that would cut them off. Otherwise run:\ntruncate -s ${session.size} '${path.replaceAll("'", "'\\''")}'\nDon't start the session until this says "Done", in about ${waitSeconds} seconds.`);
	let written = 0;
	const onlyOurs = (): boolean => statSync(path, { throwIfNoEntry: false })?.size === session.size + written;
	try {
		written = writeSync(file, bytes);
		fsyncSync(file);
		if (written < bytes.length) throw new Error("the disk took only part of it");
		// A Pi that read the session before the write shows up when it has loaded its extensions.
		sleep(waitSeconds);
		if (!onlyOurs()) throw new Error("something else wrote to the session at the same moment");
		if (!isDeepStrictEqual(managerOf(load(path)).buildSessionProjection().messages, projection.messages)) throw new Error("the window is not the one that was checked");
		const late = holders(path);
		if (late.length > 0) throw new Error(`process ${named(late)} opened the session at the same moment`);
	} catch (error) {
		// Not left to the fitter when something else wrote: the edit can hide a turn from read.
		const next = onlyOurs()
			? "If the session has newer turns, don't undo the edit, apply the batch again. Otherwise undo it with the truncate command above"
			: "Don't undo the edit, that would cut off what was written. Apply the batch again";
		throw new Error(`The edit is not in place as planned: ${(error as Error).message}. Stop any Pi that has the session. ${next}`);
	}
	say("Done. Nothing else has the session open.");
}
