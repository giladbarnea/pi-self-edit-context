// Renders saved calls of the three tools inside a real Pi process, since index.ts loads only through Pi's extension loader.
// Reads requests from $RENDER_REQUESTS and writes one answer per request to $RENDER_ANSWERS, at session start.
import { readFileSync, writeFileSync } from "node:fs";
import { createEventBus, initTheme, ToolExecutionComponent, type ExtensionAPI, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import selfEditContext from "../../index.ts";
import { editTable, outlineTable, readTable } from "../../render.ts";

type Request =
	| { kind: "rows"; toolName: string; args: Record<string, unknown>; text?: string; isError?: boolean; width: number; expanded: boolean }
	| { kind: "parse"; toolName: string; args: Record<string, unknown>; text: string }
	| { kind: "colors"; toolName: string; args: Record<string, unknown>; text: string; isError?: boolean; expanded?: boolean }
	| { kind: "lookup"; toolName: string };

const PARSERS: Record<string, (text: string, args: Record<string, unknown>) => unknown> = { context_outline: outlineTable, context_read: readTable, edit_context: editTable };
/** A theme that writes its tokens out, so a test can read which color each fact has. */
const tokenTheme = { fg: (token: string, text: string) => `[${token}:${text}]`, bold: (text: string) => `*${text}*` };

const tools = new Map<string, ToolDefinition>();
const events = createEventBus();
/** Pretty Codemode's renderer lookup, as it asks on Pi's shared event bus. */
function lookup(toolName: string): unknown {
	const request: { toolName: string; renderers?: unknown } = { toolName };
	events.emit("pi-tool-renderers:lookup", request);
	return request.renderers;
}
/** What the lookup answered for each tool at the moment Pi was asked to register it. */
const beforeRegistration: Record<string, unknown> = {};
selfEditContext({
	registerTool: (tool: ToolDefinition) => {
		beforeRegistration[tool.name] = lookup(tool.name) ?? null;
		tools.set(tool.name, tool);
	},
	on: () => undefined,
	events,
} as unknown as ExtensionAPI);

/** The call as Pi's own component draws it: plain-text rows without the blank row before it, and whether any row overflowed the width. */
function rows(request: Extract<Request, { kind: "rows" }>): { rows: string[]; overflow: string[] } {
	const component = new ToolExecutionComponent(request.toolName, "call-1", request.args, { showImages: false }, tools.get(request.toolName), { requestRender() {} } as never, "/");
	component.setArgsComplete();
	component.markExecutionStarted();
	if (request.text !== undefined) component.updateResult({ content: [{ type: "text", text: request.text }], isError: request.isError ?? false }, false);
	component.setExpanded(request.expanded);
	const lines = component.render(request.width);
	return { rows: lines.map(stripTerminalSequences).slice(1), overflow: lines.filter((line) => visibleWidth(line) > request.width).map(stripTerminalSequences) };
}

function answer(request: Request): unknown {
	if (request.kind === "rows") return rows(request);
	if (request.kind === "parse") return PARSERS[request.toolName]!(request.text, request.args) ?? null;
	if (request.kind === "lookup") {
		const answer = lookup(request.toolName);
		return { registered: tools.has(request.toolName), answered: answer !== undefined, sameDefinition: answer !== undefined && answer === tools.get(request.toolName), beforeRegistration: beforeRegistration[request.toolName] ?? null };
	}
	const [isError, expanded] = [request.isError ?? false, request.expanded ?? false];
	const context = { args: request.args, isError, isPartial: false, expanded };
	return tools.get(request.toolName)!.renderResult!({ content: [{ type: "text", text: request.text }], details: undefined }, { expanded, isPartial: false }, tokenTheme as never, context as never).render(400).join("\n");
}

export default function (pi: ExtensionAPI): void {
	pi.on("session_start", () => {
		initTheme("dark", false);
		const requests = JSON.parse(readFileSync(process.env.RENDER_REQUESTS!, "utf8")) as Request[];
		writeFileSync(process.env.RENDER_ANSWERS!, JSON.stringify(requests.map(answer)));
	});
}
