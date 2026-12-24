// The command line of offline.sh. Pi loads this file as an extension, and it ends that Pi before a session starts.
import { writeSync } from "node:fs";
import { apply, check, findSession, read } from "../../offline.ts";

const USAGE = `Usage:
  offline.sh read SESSION               Print the session's history to stdout, one message per line.
  offline.sh check SESSION BATCH.json   Test a batch, and print the window it gives the same way.
  offline.sh apply SESSION BATCH.json   Append a batch to a stopped session.

SESSION is a session file or the start of a session ID. Only apply changes the session.
BATCH.json: {"leaf": ID, "mergeSystemMessages": true, "operations": [...]}
  leaf                 The last entry you had read; read prints it. Later turns are kept.
  mergeSystemMessages  Optional. Leave one system message, with the current prompt and tools.
  operations           Optional. What edit_context takes.`;

const COMMANDS: Record<string, (session: string, batch: string) => void> = { read, check, apply };

export default function offlineCommand(): void {
	const [name = "", session, ...batch] = process.argv.slice(process.argv.indexOf("--") + 1);
	const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
	try {
		if (!command || session === undefined || batch.length !== (command === read ? 0 : 1)) throw new Error(USAGE);
		command(findSession(session), batch[0]);
	} catch (error) {
		writeSync(2, `${(error as Error).message}\n`);
		process.exit(1);
	}
	process.exit(0);
}
