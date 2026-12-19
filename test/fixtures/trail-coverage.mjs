// Fit-time metadata must cover every complete removal, even after overlapping folds and partial restores.
export function uncoveredPerRequest(entries) {
	const uncovered = [];
	const removed = new Set();
	const covered = new Set();
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === "self-edit-context.range") {
			for (const id of entry.data.members) covered.add(id);
		}
		if (entry.type === "context_edit") {
			if (entry.replacement === null) removed.add(entry.targetId);
			else removed.delete(entry.targetId);
		}
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		const missing = [...removed].filter(id => !covered.has(id));
		if (missing.length) uncovered.push({ before: entry.id, missing });
	}
	return uncovered;
}
