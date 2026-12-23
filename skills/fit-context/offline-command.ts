// The command line of offline.sh. Pi loads this file as an extension, and it ends that Pi before a session starts.
import { writeSync } from "node:fs";
import { apply, check, findSession, read } from "../../offline.ts";

const USAGE = `Usage:
  offline.sh read SESSION HISTORY.jsonl             Write the session's history to a new file, one message per line.
  offline.sh check SESSION BATCH.json WINDOW.jsonl  Test a batch, and write the window it gives to a new file.
  offline.sh apply SESSION BATCH.json [COPY]        Append a batch to a stopped session. COPY is where to keep the
                                                    session as it was; by default, a new file next to the batch.

SESSION is a session file or the start of a session ID. Only apply changes the session.
BATCH.json: {"leaf": ID, "mergeSystemMessages": true, "operations": [...]}
  leaf                 The last entry you had read; read prints it. Later turns are kept.
  mergeSystemMessages  Optional. Leave one system message, with the current prompt and tools.
  operations           Optional. What edit_context takes.`;

const COMMANDS: Record<string, { values: number[]; run: (session: string, ...values: string[]) => string }> = {
	read: { values: [1], run: read },
	check: { values: [2], run: check },
	apply: { values: [1, 2], run: (session, batch, copyPath) => apply(session, batch, { copyPath }) },
};

export default function offlineCommand(): void {
	const [name, session, ...values] = process.argv.slice(process.argv.indexOf("--") + 1);
	const command = Object.hasOwn(COMMANDS, name ?? "") ? COMMANDS[name] : undefined;
	try {
		if (!command || session === undefined || !command.values.includes(values.length)) throw new Error(USAGE);
		// Not console.log, which Pi sends to stderr in print mode.
		writeSync(1, `${command.run(findSession(session), ...values)}\n`);
	} catch (error) {
		writeSync(2, `${(error as Error).message}\n`);
		process.exit(1);
	}
	process.exit(0);
}
