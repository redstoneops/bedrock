import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ai } from "@bedrock/ai";
import { ArtifactStore } from "@bedrock/context";
import { type BedrockEvent, defaultConfig } from "@bedrock/protocol";
import { Sandbox } from "@bedrock/sandbox";
import { contentTag } from "@bedrock/tools";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { QuickSession } from "../src/quick.ts";
import { toolDescription, toolPreview } from "../src/tool-display.ts";

it("keeps form values, HTML and query strings off browser cards", () => {
	for (const action of ["open", "preview", "fill"]) {
		const card = toolDescription("browser", {
			action,
			url: "https://example.org/path?secret=hidden",
			html: "hidden",
			value: "hidden",
		});
		expect(card.args).toEqual({ action });
		expect(JSON.stringify(card)).not.toContain("hidden");
		if (action === "open") expect(card.label).toBe("browser open example.org");
	}
	expect(toolDescription("bash", { command: "sleep 5", background: true }).label).toBe("background $ sleep 5");
	expect(toolDescription("task", { action: "wait", id: "task-1" }).label).toBe("task wait task-1");
});

it("bounds previews, strips terminal escapes and redacts credential-shaped output", () => {
	const sample = (text: string) => ({ content: [{ type: "text", text }] });
	const example = `\x1b[31mhello\x1b[0m\u202e\x07\nTOKEN=${"x".repeat(20)}`;
	expect(toolPreview(sample(example))).toEqual(["hello", "TOKEN=***"]);
	expect(toolDescription("code", { reason: example, content: "hidden", path: "src/add.ts" })).toEqual({
		label: "create src/add.ts",
		reason: "hello TOKEN=***",
		args: { path: "src/add.ts", dryRun: false },
	});
	const output = sample(`${"x".repeat(10000)}\n${Array.from({ length: 200 }, (_, i) => i).join("\n")}`);
	const rows = toolPreview(output);
	expect(rows).toHaveLength(80);
	expect(rows[0]).toHaveLength(320);
	expect(rows.at(-1)).toContain("truncated");
	expect(toolPreview(output, false, true).at(-1)).toBe("199");
	expect(toolPreview(output, true)).toEqual(["196", "197", "198", "199"]);
});

it("streams a running command and attaches one reason, an actual diff and an exit status to its calls", async () => {
	const workspace = mkdtempSync(join(tmpdir(), "bedrock-tool-card-"));
	try {
		const source = "export const sum = (a,b) => a-b;\n";
		writeFileSync(join(workspace, "sum.mjs"), source);
		const faux = fauxProvider();
		const models = createModels();
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([
				fauxToolCall("code", {
					path: "sum.mjs",
					tag: contentTag(source),
					reason: "Somar os argumentos",
					edits: [{ old: "a-b", new: "a+b" }],
				}),
			]),
			fauxAssistantMessage([
				fauxToolCall("bash", {
					command: "node -e \"import('./sum.mjs').then(({sum}) => console.log(sum(2,3)))\"",
					reason: "Conferir o resultado",
				}),
			]),
			fauxAssistantMessage("Resultado conferido."),
		]);
		const events: BedrockEvent[] = [];
		const session = new QuickSession({
			ai: new Ai({ config: defaultConfig(), models }),
			workspace,
			sandbox: new Sandbox({ workspace, preset: "yolo", autonomous: true }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			onEvent: (event) => events.push(event),
		});
		await session.send("Corrija e confira a soma.");
		expect(readFileSync(join(workspace, "sum.mjs"), "utf8")).toContain("a+b");
		expect(events.some((e) => e.type === "worker_activity" && e.activity === "coding")).toBe(true);
		const completed = events
			.filter((e) => e.type === "tool_call")
			.map((e) => e.card)
			.filter((c) => c.status === "ok");
		expect(completed[0]).toMatchObject({
			name: "code",
			reason: "Somar os argumentos",
			diffStat: { additions: 1, deletions: 1 },
		});
		expect(completed[0].preview?.join("\n")).toContain("-export const sum = (a,b) => a-b;");
		expect(completed[0].preview?.join("\n")).toContain("+export const sum = (a,b) => a+b;");
		expect(completed[1]).toMatchObject({ name: "bash", exitCode: 0, reason: "Conferir o resultado" });
		const live = events.findIndex(
			(e) => e.type === "tool_progress" && e.toolCallId === completed[1].toolCallId && e.preview.includes("5"),
		);
		expect(live).toBeGreaterThan(0);
		expect(live).toBeLessThan(events.findIndex((e) => e.type === "tool_call" && e.card === completed[1]));
	} finally {
		rmSync(workspace, { recursive: true, force: true });
	}
});

it("keeps the middle of a failed command readable without hiding gaps or changing a successful preview", () => {
	const lines = Array.from({ length: 250 }, (_, i) => `line ${i}`);
	lines[100] = "\x1b[33mAssertionError: item total\x1b[0m";
	lines[110] = "actual: 31";
	lines[119] = "expected: 42";
	const result = { content: [{ type: "text", text: lines.join("\n") }] };
	const output = toolPreview(result, false, true, true);
	expect(output.length).toBeLessThanOrEqual(80);
	expect(output[0]).toBe("line 0");
	expect(output.at(-1)).toBe("line 249");
	expect(output.filter((row) => row.includes("truncated"))).toHaveLength(4);
	expect(output.filter((row) => row.includes(":"))).toEqual([
		"AssertionError: item total",
		"actual: 31",
		"expected: 42",
	]);
	expect(output).toContain("line 99");
	expect(output).toContain("line 120");
	expect(toolPreview(result, false, true)).not.toContain("actual: 31");
	expect(toolPreview(result, true, true, true)).toEqual(lines.slice(-4));
});
