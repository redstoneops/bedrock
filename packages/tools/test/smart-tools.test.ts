import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactStore } from "@bedrock/context";
import { MemoryAuditLog, Sandbox } from "@bedrock/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import {
	createAskTool,
	createBashTool,
	createComputeTool,
	createEditTool,
	createOutlineTool,
	createReadTool,
	createSaveSkillTool,
	describeToolCall,
	extractErrorDigest,
	extractSymbols,
	type ToolContext,
} from "../src/index.ts";

const dirs: string[] = [];
function workspace(files: Record<string, string> = {}): { dir: string; ctx: ToolContext } {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-smart-tools-"));
	dirs.push(dir);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(join(dir, path, ".."), { recursive: true });
		writeFileSync(join(dir, path), content, "utf8");
	}
	return {
		dir,
		ctx: {
			workspace: dir,
			sandbox: new Sandbox({ workspace: dir, preset: "yolo", autonomous: true, audit: new MemoryAuditLog() }),
			artifacts: new ArtifactStore({ kind: "memory" }),
			todos: [],
		},
	};
}

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("compute tool", () => {
	it("computes exact arithmetic in node and python without shell-quoting bugs", async () => {
		const { ctx } = workspace();
		const compute = createComputeTool(ctx);

		const nodeRes = await compute.execute("1", {
			language: "node",
			code: "console.log((2n ** 100n).toString());",
		});
		expect(nodeRes.isError).toBe(false);
		expect(JSON.stringify(nodeRes.content)).toContain("1267650600228229401496703205376");

		const pyRes = await compute.execute("2", {
			code: "print(Fraction(1, 3) + Fraction(1, 6))",
		});
		expect(pyRes.isError).toBe(false);
		expect(JSON.stringify(pyRes.content)).toContain("1/2");
	});
});

describe("outline tool", () => {
	it("finds modified methods, constructors and typed arrows without counting control flow or type imports", () => {
		const code = [
			"import {",
			"  type Page,",
			"} from 'app';",
			"export class Service {",
			"  constructor(options: Options = {}) {}",
			"  static get id(): string { return 'svc'; }",
			"  private async run<T>(value: T): Promise<T> {",
			"    for (const item of values) {",
			"      if (item.ready) {",
			"        while (active) {",
			"          switch (item.state) {",
			"          }",
			"        }",
			"      }",
			"    }",
			"    return value;",
			"  }",
			"  async *#stream() { yield 1; }",
			"  fetch(",
			"    onRead: (path: string) => void,",
			"  ): boolean { return true; }",
			"}",
			"let close: () => void = () => {};",
			"const call = service.fetch(",
			"  path,",
			");",
		].join("\n");
		expect(extractSymbols(code).map((symbol) => symbol.line)).toEqual([4, 5, 6, 7, 18, 19, 23]);
	});

	it("still identifies type aliases, Rust, Go, Markdown and Lean declarations", () => {
		const source = [
			"type State = 'live' | 'done';",
			"pub type Word = u16;",
			"type Count int64",
			"type Client struct {",
			"type Item: Send;",
			"type Keys[T any] []T",
			"func (s *Service) Save() {}",
			"## Status",
			"lemma ready : True := trivial",
		];
		expect(extractSymbols(source.join("\n")).map((item) => item.text)).toEqual(source);
	});

	it("uses the same whole-file tag as a late read window", async () => {
		const { ctx } = workspace({
			"src/large.ts": `${"//".padEnd(100, "z").concat("\r\n").repeat(6500)}export function last() {}\r\n`,
		});
		const output = await createOutlineTool(ctx).execute("1", { path: "src/large.ts" });
		const read = await createReadTool(ctx).execute("2", { path: "src/large.ts", offset: 6500, limit: 1 });
		expect((output.content[0] as { text: string }).text).toContain("6501:export function last()");
		expect(output.details).toMatchObject({
			tag: (read.details as { tag: string }).tag,
			lines: 6501,
			symbols: 1,
			truncated: false,
		});
	});

	it("paginates symbol rows by source line and can filter late declarations", async () => {
		const { ctx } = workspace({ "many.ts": "class One {}\n// spacer\nclass Two {}\n// spacer\nclass Three {}\n" });
		const outline = createOutlineTool(ctx);
		const first = await outline.execute("1", { path: "many.ts", maxSymbols: 2 });
		expect(first.details).toMatchObject({ symbols: 2, truncated: true, nextOffset: 4 });
		expect((first.content[0] as { text: string }).text).toContain("offset 4");
		const second = await outline.execute("2", { path: "many.ts", offset: 4 });
		expect(second.details).toMatchObject({ symbols: 1, truncated: false });
		expect((second.content[0] as { text: string }).text).toContain("5:class Three");
		const match = await outline.execute("3", { path: "many.ts", query: "THREE", maxSymbols: 1 });
		expect(match.details).toMatchObject({ symbols: 1, truncated: false });
		expect((match.content[0] as { text: string }).text).toContain("5:class Three");
	});

	it("extracts TypeScript, Python, and Lean symbols with line numbers and content tag", async () => {
		const { ctx } = workspace({
			"src/math.ts":
				"export interface Vec { x: number }\nexport function add(a: number, b: number) { return a + b; }\n",
			"proof.lean": "theorem square_peg (n : Nat) : n = n := rfl\nlemma helper : True := trivial\n",
		});
		const outline = createOutlineTool(ctx);

		const tsOut = await outline.execute("1", { path: "src/math.ts" });
		const tsText = (tsOut.content[0] as { text: string }).text;
		expect(tsText).toContain("¶src/math.ts#");
		expect(tsText).toContain("1:export interface Vec");
		expect(tsText).toContain("2:export function add");

		const leanOut = await outline.execute("2", { path: "proof.lean" });
		const leanText = (leanOut.content[0] as { text: string }).text;
		expect(leanText).toContain("1:theorem square_peg");
		expect(leanText).toContain("2:lemma helper");

		const escaped = await outline.execute("3", { path: "../etc/passwd" });
		expect(escaped.isError).toBe(true);
	});
});

describe("save_skill tool", () => {
	it("writes validated SKILL.md into .agents/skills/<name>/SKILL.md and refuses bad names", async () => {
		const { dir, ctx } = workspace();
		const saveSkill = createSaveSkillTool(ctx);

		const bad = await saveSkill.execute("1", {
			name: "Bad_Name",
			description: "desc",
			body: "steps",
		});
		expect(bad.isError).toBe(true);

		const ok = await saveSkill.execute("2", {
			name: "lean-tactics",
			description: "Verify Lean proofs with lake env lean",
			body: "Run `lake env lean File.lean` before finishing.",
		});
		expect(ok.isError).toBeUndefined();
		const savedPath = join(dir, ".agents", "skills", "lean-tactics", "SKILL.md");
		expect(existsSync(savedPath)).toBe(true);
		const content = readFileSync(savedPath, "utf8");
		expect(content).toContain("name: lean-tactics");
		expect(content).toContain("Verify Lean proofs");
		const replacement = { name: "lean-tactics", description: "New description", body: "New steps." };
		expect((await saveSkill.execute("3", replacement)).isError).toBe(true);
		expect(readFileSync(savedPath, "utf8")).toBe(content);
		expect((await saveSkill.execute("4", { ...replacement, overwrite: true })).isError).toBeUndefined();
		expect(readFileSync(savedPath, "utf8")).toContain("New steps.");
	});
});

describe("inline edit tag recovery and card labels", () => {
	it("includes the current ¶path#TAG header when an edit fails on a stale tag", async () => {
		const { ctx } = workspace({ "a.ts": "const x = 1;\n" });
		const edit = createEditTool(ctx);
		const res = await edit.execute("1", { patch: "¶a.ts#0000\nPUT 1\nconst x = 2;" });
		expect(res.isError).toBe(true);
		expect((res.content[0] as { text: string }).text).toContain("Current header: ¶a.ts#");
	});

	it("renders concise card labels for compute, outline, and save_skill", () => {
		expect(describeToolCall("compute", { language: "python", code: "print(2+2)\nprint(3)" })).toBe(
			"compute (python) print(2+2)",
		);
		expect(describeToolCall("outline", { path: "src/app.ts" })).toBe("outline src/app.ts");
		expect(describeToolCall("save_skill", { name: "fast-tests" })).toBe("save_skill fast-tests");
	});

	it("forwards ask options to ctx.ask and does not terminate the agent turn", async () => {
		const { ctx } = workspace({});
		const seen: Array<{ q: string; opts?: string[] }> = [];
		ctx.ask = async (q, opts) => {
			seen.push({ q, opts });
			return "Started service on 8081";
		};
		const ask = createAskTool(ctx);
		const res = await ask.execute("1", { question: "Start local API?", options: ["Running on 8080", "Skip"] });
		expect(seen).toEqual([{ q: "Start local API?", opts: ["Running on 8080", "Skip"] }]);
		expect(res.terminate).toBeUndefined();
		expect((res.content[0] as { text: string }).text).toContain("Started service on 8081");
	});

	it("keeps both assertion values when shell output exceeds the line budget", async () => {
		const { ctx } = workspace({});
		const command = `node -e 'for(let i=0;i<800;i++)console.log("before", i);
console.log("AssertionError: item total");
console.log("  actual: 31,");
console.log("  expected: 42,");
for(let i=0;i<800;i++)console.log("after",i);process.exitCode=1'`;
		const result = await createBashTool(ctx).execute("1", { command });
		expect(result.isError).toBe(true);
		const output = (result.content[0] as { text: string }).text;
		expect(output).toContain("Key errors:\n  AssertionError: item total\n  actual: 31,\n  expected: 42,");
		expect(output).toContain("full output: artifact");
		expect(output).not.toContain("before 799");
		expect(extractErrorDigest("\x1b[31mAssertionError: mismatch\x1b[0m\nactual: 0,\nexpected: 1,", 2)).toEqual([
			"AssertionError: mismatch",
			"actual: 0,",
		]);
	});

	it("surfaces key compiler/test errors at the top of truncated failing bash output", async () => {
		const digest = extractErrorDigest(
			"ok line\nsrc/math.ts:14:5: error TS2322: Type 'string' is not assignable to type 'number'\nAssertionError: expected 4 to be 5\n",
		);
		expect(digest).toHaveLength(2);
		expect(digest[0]).toContain("error TS2322");
		expect(digest[1]).toContain("AssertionError");

		const { ctx } = workspace({});
		const bash = createBashTool(ctx);
		// An immediate process.exit() can drop buffered stdout on a CI pipe.
		const res = await bash.execute("1", {
			command:
				"node -e \"for(let i=0;i<300;i++)console.log('noise '+i);console.error('src/a.ts:9:1: error TS2304: Cannot find name foo');for(let i=0;i<300;i++)console.log('tail '+i);process.exitCode=1\"",
		});
		expect(res.isError).toBe(true);
		const out = (res.content[0] as { text: string }).text;
		expect(out).toContain("Key errors:");
		expect(out).toContain("201 lines /");
		expect(out).toContain("tail 299");
		expect(out).toContain("full output: artifact");
		expect(out).toContain("error TS2304: Cannot find name foo");
	});
});
