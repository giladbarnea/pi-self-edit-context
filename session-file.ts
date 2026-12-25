// Lets another process, such as the skill's offline.sh, see that a running Pi has a session.
import { closeSync, existsSync, openSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Pi opens its session file only for each write, so nothing shows which session a running Pi has. This keeps the file open
 * for reading; the system closes it however the process ends. Windows can't list who has a file open, so there it does nothing.
 */
export function holdSessionFile(pi: ExtensionAPI): void {
	if (process.platform === "win32") return;
	let held: number | undefined;
	const hold = (path: string | undefined): void => {
		const previous = held;
		held = path !== undefined && existsSync(path) ? openSync(path, "r") : undefined;
		if (previous !== undefined) closeSync(previous);
	};
	pi.on("session_start", (_event, { sessionManager }) => hold(sessionManager.getSessionFile()));
	// A new session gets its file during its first turn, and a file can be replaced while Pi runs. Both events follow a turn's end;
	// for turn_end itself, Pi would rebuild the whole context in every round.
	pi.on("turn_start", (_event, { sessionManager }) => hold(sessionManager.getSessionFile()));
	pi.on("agent_end", (_event, { sessionManager }) => hold(sessionManager.getSessionFile()));
	pi.on("session_shutdown", () => hold(undefined));
}
