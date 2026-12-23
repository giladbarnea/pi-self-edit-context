// Edits the session file of a stopped Pi: reads its history, compiles a batch with edit_context's compiler, and appends the result.
// Nothing here is part of the extension; skills/fit-context/offline-command.ts gives it a command line.
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, writeFileSync, writeSync } from "node:fs";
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
/** The last record of a fit. It switches the fit on; see writesOf. */
const FIT_ENTRY = "self-edit-context.fit";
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
	if (start < bytes.length) throw new Error(`${path} ends in the middle of a line. If a Pi has the session open, wait and try again. If none has, a write was cut short: opening the session in Pi repairs the file, and an edit that was cut short doesn't count`);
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
	const holders = process.platform === "linux" ? linuxHoldersOf(path) : lsofHoldersOf(path);
	return holders.filter(({ pid }) => pid !== process.pid);
}

function linuxHoldersOf(path: string): Holder[] {
	return readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((pid) => {
		const descriptors = unlessGone(() => readdirSync(`/proc/${pid}/fd`)) ?? [];
		const open = descriptors.some((descriptor) => unlessGone(() => readlinkSync(`/proc/${pid}/fd/${descriptor}`)) === path);
		return open ? [{ pid: Number(pid), name: unlessGone(() => readFileSync(`/proc/${pid}/comm`, "utf8").trim()) ?? "ended" }] : [];
	});
}

/** A process or its descriptor can go away while it is being read, and another user's can't be read. Any other error means we don't know. */
function unlessGone<T>(look: () => T): T | undefined {
	try { return look(); } catch (error) {
		if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes((error as NodeJS.ErrnoException).code!)) return undefined;
		throw error;
	}
}

function lsofHoldersOf(path: string): Holder[] {
	const { error, status, stdout, stderr } = spawnSync("lsof", ["-w", "-Fpc", "--", path], { encoding: "utf8" });
	const holders = [...(stdout ?? "").matchAll(/^p(\d+)\nc(.*)$/gm)].map(([, pid, name]) => ({ pid: Number(pid), name }));
	// "Nobody" is exit code 1 without a word. lsof also exits with 1 when it fails, but then it says why.
	if (error || stderr.trim() || (holders.length === 0 && status !== 1)) throw new Error(`lsof could not check who has ${path} open: ${error?.message ?? (stderr.trim() || `exit code ${status}`)}`);
	return holders;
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
	if (manager.getEntryCount() === session.entries.length) throw new Error("Nothing to apply: the batch leaves the window as it is");
	manager.appendCustomEntry(FIT_ENTRY);
	const records = manager.getEntries().slice(session.entries.length);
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

/** One line of JSON per message: what it is, whether the window has it, its blocks by ID, and its original when an edit changed it. */
function historyOf(entries: SessionEntry[], projection: SessionProjection): string {
	const projected = new Map(projection.entries.map((entry) => [entry.sourceEntry.id, entry]));
	const removed = new Map(projection.entries.flatMap(({ sourceEntry }) => (sourceEntry.type === "context_edit" ? [[sourceEntry.targetId, sourceEntry.replacement === null] as const] : [])));
	const rows = entries.flatMap((entry, index): object[] => {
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
	return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

/** Session text is private, and an existing file may be another fit's record. */
function writeNew(path: string, text: string): void {
	writeFileSync(path, text, { flag: "wx", mode: 0o600 });
}

export function read(path: string, outputPath: string): string {
	const manager = managerOf(load(path));
	const projection = manager.buildSessionProjection();
	writeNew(outputPath, historyOf(manager.getBranch(), projection));
	return `${outputPath}: the history of ${manager.getSessionId()}, window ${thousands(tokensOf(projection))} est. Leaf: ${manager.getLeafId()}`;
}

export function check(path: string, batchPath: string, outputPath: string): string {
	const { records, base, projection, effects } = compile(load(path), readBatch(batchPath));
	writeNew(outputPath, historyOf(visibleEntries(projection).map(({ sourceEntry }) => sourceEntry), projection));
	const implied = effects.length === 0 ? "" : `\nImplied effects: ${effects.join("; ")}.`;
	return `Accepted, nothing written to the session. ${records.length} records would be added; window ${thousands(tokensOf(base))} → ${thousands(tokensOf(projection))} est. The new window is in ${outputPath}.${implied}`;
}

export type Write = { position: number; bytes: Buffer };

/**
 * The writes that add the records so that all of them count or none, wherever they are interrupted. Pi skips a line that isn't
 * JSON, and its window follows the parents of the file's last entry.
 * 1. The records as one line that isn't JSON, then the last record with the old leaf as its parent: the old window.
 * 2. The records as they are. The last entry still leads past them to the old leaf.
 * 3. One byte, which turns the last record's "ParentId" into a second "parentId". JSON takes the later one, which leads to the records.
 */
export function writesOf(size: number, leaf: string, records: SessionEntry[]): Write[] {
	const { parentId, ...last } = records.at(-1)!;
	const body = records.slice(0, -1).map((record) => `${JSON.stringify(record)}\n`).join("");
	const toSwitch = `{"parentId":"${leaf}","`;
	const inert = `#${body.slice(1, -1).replaceAll("\n", " ")}\n${toSwitch}ParentId":"${parentId}",${JSON.stringify(last).slice(1)}\n`;
	return [
		{ position: size, bytes: Buffer.from(inert) },
		{ position: size, bytes: Buffer.from(body) },
		{ position: size + Buffer.byteLength(body + toSwitch), bytes: Buffer.from("p") },
	];
}

const PART_ONLY = "the disk took only part of the batch";

/** Carry out the writes, or throw. "Not applied" means that the file is without them. */
function write(path: string, size: number, [added, ...changes]: Write[]): void {
	// In this order, because opening to append would create a missing file. Appending can't overwrite what another process adds.
	const changing = openSync(path, "r+");
	const appending = openSync(path, "a");
	let written = 0;
	/** Cut our records off if they are the end of the file. Anything after them is another process's, and must stay. */
	const remove = (): boolean => {
		try {
			const end = fstatSync(changing).size;
			const oursIsLast = end === size + written || readFileSync(path).subarray(-written).equals(added.bytes.subarray(0, written));
			if (oursIsLast) ftruncateSync(changing, end - written);
			return oursIsLast;
		} catch { return false; }
	};
	try {
		written = writeSync(appending, added.bytes);
		if (fstatSync(changing).size !== size + written) throw new Error("something else wrote to the session at the same moment. Find out what still writes to it before you try again");
		if (written < added.bytes.length) throw new Error(PART_ONLY);
		// Each write reaches the disk before the next, so a power loss can't mix them.
		fsyncSync(changing);
		for (const { position, bytes } of changes) {
			if (writeSync(changing, bytes, 0, bytes.length, position) < bytes.length) throw new Error(PART_ONLY);
			fsyncSync(changing);
		}
	} catch (error) {
		const reason = (error as Error).message;
		throw new Error(remove() ? `Not applied: ${reason}` : `Not finished: ${reason}. The records could not be removed. Stop any Pi that has the session, then run read: the edit counts only if the entries you edited are replaced or removed`);
	} finally {
		// Everything is on the disk by now, or removed, so an error here changes nothing.
		for (const file of [appending, changing]) try { closeSync(file); } catch {}
	}
}

/**
 * A shell command that cuts the file back if it ends with exactly this edit and lsof says that nobody has it open: exit code 1
 * without a word. A missing or failing lsof is not that answer.
 */
function takeBackCommand(path: string, before: number, after: number): string {
	const refusal = "Not taken back: a process has the session open, lsof is missing or failed, the session has newer entries, or the edit never finished and does not count";
	return `f='${path.replaceAll("'", "'\\''")}'; o=$(lsof -w -t -- "$f" 2>&1); if [ $? -eq 1 ] && [ -z "$o" ] && [ $(wc -c < "$f") -eq ${after} ]; then truncate -s ${before} "$f"; else echo '${refusal}' >&2; false; fi`;
}

/** Print a line, or throw if not all of it got out. */
export function print(text: string): void {
	const bytes = Buffer.from(`${text}\n`);
	if (writeSync(1, bytes) < bytes.length) throw new Error("The output took only part of the text");
}

type ApplyOptions = { holders?: typeof holdersOf; waitSeconds?: number; say?: (text: string) => void };

/** Add the whole batch or nothing, then look for a Pi that read the session before the write. Tests replace the options. */
export function apply(path: string, batchPath: string, { holders = holdersOf, waitSeconds = LATE_START_SECONDS, say = print }: ApplyOptions = {}): string {
	const demandStopped = (): void => {
		const found = holders(path);
		if (found.length > 0) throw new Error(`Nothing written: process ${named(found)} has this session open. Stop it first`);
	};
	demandStopped();
	const session = load(path);
	const { records, base, projection } = compile(session, readBatch(batchPath));
	const writes = writesOf(session.size, session.entries.at(-1)!.id, records);
	// Compiling a large session takes seconds, enough for a Pi to start.
	demandStopped();
	if (statSync(path).size !== session.size) throw new Error("Nothing written: the session changed while the batch was being checked. Something still writes to it");
	// Before the write, so that it is there after an interruption too. If nobody can read it, this throws and nothing is written.
	say(`Adding ${records.length} records to ${path}. Window ${thousands(tokensOf(base))} → ${thousands(tokensOf(projection))} est.\nIf this is interrupted, either all of them count or none. To take them back, stop any Pi that has the session, then run:\n${takeBackCommand(path, session.size, session.size + writes[0].bytes.length)}`);
	write(path, session.size, writes);
	// The look for a late Pi must happen even if the output was closed meanwhile.
	try { say(`Applied. Don't start the session yet. Waiting ${waitSeconds} seconds for any Pi that was already starting to show up.`); } catch {}
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitSeconds * 1000);
	const recheck = "if the entries you edited are no longer replaced or removed, apply the batch again";
	let sameWindow: boolean;
	let late: Holder[];
	try {
		sameWindow = isDeepStrictEqual(managerOf(load(path)).buildSessionProjection().messages, projection.messages);
		late = holders(path);
	} catch (error) {
		throw new Error(`Applied, but the check afterwards failed: ${(error as Error).message}. Make sure that no Pi has the session open, then run read: ${recheck}`);
	}
	if (!sameWindow) throw new Error(`Applied, but something else wrote to the session at the same moment. Run read: ${recheck}`);
	if (late.length > 0) throw new Error(`Applied, but process ${named(late)} opened this session at the same moment. If it is a Pi, it may have the old window: stop it, then run read. If the entries you edited are no longer replaced or removed, apply the batch again`);
	return "Done. Nothing else has the session open.";
}
