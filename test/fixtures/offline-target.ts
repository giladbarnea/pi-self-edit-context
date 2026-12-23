// A scripted model for a synthetic session. A WORK prompt gets a read, then tool toggles, which make Pi add system messages, then an answer.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default async function offlineTarget(pi: ExtensionAPI): Promise<void> {
	// Stop after Pi read the session and before it starts it, until the test creates the gate file.
	const gate = process.env.TARGET_GATE;
	if (gate) {
		writeFileSync(`${gate}.waiting`, "");
		while (!existsSync(gate)) await new Promise((resolve) => setTimeout(resolve, 20));
	}
	const tool = (name: string, run: () => void | Promise<void>) =>
		pi.registerTool({ name, label: name, description: name, parameters: Type.Object({}), async execute() { await run(); return { content: [{ type: "text" as const, text: name }], details: {} }; } });
	tool("extra", () => {});
	tool("hang", () => new Promise(() => {}));
	tool("toggle", () => {
		const active = pi.getActiveTools();
		pi.setActiveTools(active.includes("extra") ? active.filter((name) => name !== "extra") : [...active, "extra"]);
	});
	pi.on("session_start", () => pi.setActiveTools(pi.getActiveTools().filter((name) => name !== "extra")));
	pi.registerCommand("back-and-reload", {
		description: "Move to the first answer with /tree, then reload",
		handler: async (_input, ctx) => {
			await ctx.navigateTree(ctx.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "assistant")!.id, {});
			await ctx.reload();
		},
	});
	const textOf = (content: any): string => (typeof content === "string" ? content : content.map((block: any) => block.text ?? "").join(""));
	const answer = (context: any) => {
		const messages = context.messages.filter((message: any) => message.role !== "system");
		appendFileSync(process.env.TARGET_LOG!, JSON.stringify({ systems: context.messages.length - messages.length, messages }) + "\n");
		const sinceUser = messages.slice(messages.findLastIndex((message: any) => message.role === "user"));
		const prompt = textOf(sinceUser[0].content);
		if (prompt.startsWith("HANG")) return fauxAssistantMessage(fauxToolCall("hang", {}));
		if (!prompt.startsWith("WORK") || sinceUser.length > 5) return fauxAssistantMessage(`ANSWER to ${prompt}`);
		if (sinceUser.length === 1) return fauxAssistantMessage([fauxText(`On it: ${prompt}`), fauxToolCall("read", { path: "/etc/hosts" })]);
		return fauxAssistantMessage(fauxToolCall("toggle", {}));
	};
	const faux = fauxProvider({ provider: "scripted", api: "scripted", models: [{ id: "agent", contextWindow: 1_000_000 }] });
	faux.setResponses(Array.from({ length: 200 }, () => answer));
	pi.registerProvider(faux.provider);
}
