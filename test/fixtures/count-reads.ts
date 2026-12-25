// Counts how often anything rebuilds the context from the whole session, and writes the count of each round to $READS_LOG.
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI): void {
	let reads = 0;
	pi.on("session_start", (_event, { sessionManager }) => {
		const prototype = Object.getPrototypeOf(sessionManager);
		const build = prototype.buildSessionProjection;
		prototype.buildSessionProjection = function (...args: unknown[]) {
			reads += 1;
			return build.apply(this, args);
		};
	});
	for (const event of ["turn_start", "agent_end"] as const) {
		pi.on(event as "turn_start", () => {
			appendFileSync(process.env.READS_LOG!, `${reads}\n`);
			reads = 0;
		});
	}
}
