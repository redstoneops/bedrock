// A controlled CLI evaluation. Each case gets its own HOME, project and model.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const binary = resolve(process.argv[2] ?? join(import.meta.dirname, "../../packages/cli/dist/main.js"));
assert(existsSync(binary), "Run npm run build -- cli first or supply a compiled main.js");
const successes = new Set(["ambiguous_retry", "mixed_code", "mixed_edit", "bom", "clear", "reason", "array-code"]);
const reports = [];
const target = "route.mjs";
const step = (name, args) => ({ tools: [{ name, args }] });
const tag = (s) => createHash("sha1").update(s.replaceAll("\r\n", "\n")).digest("hex").slice(0, 4).toUpperCase();
const code = (txt, edits, options = {}) =>
	step("code", {
		path: target,
		reason: "Update the fallback only in the selected handler",
		tag: tag(txt),
		edits,
		...options,
	});
const edit = (txt, command) => step("edit", { patch: `¶${target}#${tag(txt)}\n${command}` });
const same = (data) => ({ [target]: data });

function run(name, files, steps, expected, { denied = [], diagnostic } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "bedrock-editor-"));
	const cwd = join(dir, "project");
	const home = join(dir, "home");
	const script = join(dir, "steps.json");
	try {
		mkdirSync(cwd);
		mkdirSync(home);
		for (const [path, data] of Object.entries(files)) writeFileSync(join(cwd, path), data);
		for (const path of denied) chmodSync(join(cwd, path), 0o444);
		writeFileSync(
			script,
			JSON.stringify([
				step("read", { path: target }),
				...steps,
				step("finish", { summary: "Review the selected change.", checks: [], unverified: [] }),
			]),
		);
		const start = performance.now();
		const response = spawnSync(
			process.execPath,
			[binary, "--no-tui", "Altere somente o fallback do segundo handler e preserve o restante."],
			{
				cwd,
				env: {
					LANG: "en_US.UTF-8",
					PATH: process.env.PATH,
					HOME: home,
					BEDROCK_HOME: join(home, ".bedrock"),
					BEDROCK_SCRIPT: script,
					BEDROCK_SESSIONS_DIR: join(home, "sessions"),
				},
				encoding: "utf8",
				timeout: 30000,
				killSignal: "SIGKILL",
			},
		);
		const ms = Math.round(performance.now() - start);
		const text = response.stdout ?? "";
		const statuses = Array.from(text.matchAll(/^\s*([✓✗]) (?:code|edit|write)\b/gm), (match) => match[1]).join("");
		const expectedStatuses = name === "ambiguous_retry" ? "✗✓" : successes.has(name) ? "✓" : "✗";
		const content = Object.entries(expected).every(
			([path, value]) => existsSync(join(cwd, path)) && readFileSync(join(cwd, path)).equals(Buffer.from(value)),
		);
		const names = readdirSync(cwd).filter((path) => path !== ".bedrock");
		const paths = names.length === Object.keys(expected).length && names.every((key) => Object.hasOwn(expected, key));
		const details = diagnostic ? diagnostic.test(text) : true;
		const passed =
			response.status === 0 && !response.error && paths && content && details && statuses === expectedStatuses;
		reports.push({
			name,
			passed,
			content,
			paths,
			details,
			statuses,
			expectedStatuses,
			exit: response.status,
			error: response.error?.code,
			ms,
		});
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
const repeated =
	"export function preview(value) {\n  return value ?? 0;\n}\nexport function submit(value) {\n  return value ?? 0;\n}\n";
const old = "return value ?? 0;",
	to = "return value ?? 1;";
const duplicate = { old, new: to };
const expected = `${repeated.slice(0, repeated.lastIndexOf(old)) + to}\n}\n`;
run("ambiguous", same(repeated), [code(repeated, [duplicate])], same(repeated), { diagnostic: /lines 2, 5/ });
run(
	"ambiguous_retry",
	same(repeated),
	[code(repeated, [duplicate]), code(repeated, [{ ...duplicate, line: 5 }])],
	same(expected),
);
run(
	"wrong_line",
	same(repeated),
	[code(repeated, [{ old: "preview(value)", new: "internal(value)", line: 4 }])],
	same(repeated),
);
run(
	"second_missing",
	same(repeated),
	[
		code(repeated, [
			{ old: "submit(value)", new: "send(value)" },
			{ old: "return value ?? 4;", new: to },
		]),
	],
	same(repeated),
	{ diagnostic: /return value \?\? 0;/ },
);
run(
	"overlap",
	same(repeated),
	[
		code(repeated, [
			{ old: "function submit", new: "function save" },
			{ old: "submit(value)", new: "post(value)" },
		]),
	],
	same(repeated),
	{ diagnostic: /edit[s]? [12][^\n]*(?:edit )?[21][^\n]*overlap|edit [12]: overlapping [^\n]*edit [21]/ },
);
const mixed = "// 📚 café\r\nexport function submit(value) {\n  return value ?? 0;\n}\r\n// untouched\n";
const multi = `export function submit(value) {\n  ${old}`;
run(
	"mixed_code",
	same(mixed),
	[code(mixed, [{ old: multi, new: multi.replace(old, to) }])],
	same(mixed.replace(old, to)),
);
run("mixed_edit", same(mixed), [edit(mixed, `PUT 3\n  ${to}`)], same(mixed.replace(old, to)));
const bom = "\uFEFFexport const first = 0;\r\n// ação 🚀\r\n";
run("bom", same(bom), [edit(bom, "PUT 1\nexport const first = 1;")], same(bom.replace("0;", "1;")));
const escaped = "export const city = 'São Paulo';\n";
run("surrogate", same(escaped), [code(escaped, [{ old: "São Paulo", new: "München \ud800" }])], same(escaped));
const one = "export const total = 0;\n",
	two = "export const pending = 0;\n";
const batch = { ...same(one), "summary.mjs": two };
run(
	"readonly",
	batch,
	[edit(one, `PUT 1\nexport const total = 1;\n¶summary.mjs#${tag(two)}\nPUT 1\nexport const pending = 1;`)],
	batch,
	{ denied: ["summary.mjs"] },
);
run(
	"stale",
	batch,
	[edit(one, "PUT 1\nexport const total = 1;\n¶summary.mjs#0000\nPUT 1\nexport const pending = 1;")],
	batch,
);

run("empty-header", same(one), [step("write", { path: target, content: `¶${target}#${tag(one)}` })], same(one));
run("clear", same(one), [step("write", { path: target, content: `¶${target}#${tag(one)}\n` })], same(""));
run("replace-untagged", same(one), [step("write", { path: target, content: two })], same(one));
const valid = `¶${target}#${tag(one)}\nPUT 1\n${two}`;
run(
	"reason",
	same(one),
	[step("edit", { patch: valid, reason: "Trocar o contador de totais por pendências." })],
	same(two),
);
run(
	"reason-bad-tag",
	same(one),
	[step("edit", { patch: valid.replace(tag(one), "0000"), reason: "Preserve the tag check." })],
	same(one),
);
run("array-object", same(one), [step("edit", { patch: [valid] })], same(one));
const arr = "export const orders = [\n  [1, 2],\n  [3, 4]\n];\n";
run("array-code", same(one), [edit(one, `PUT 1\n${arr}`)], same(arr));
for (const [key, wrong] of Object.entries({
	cut: "CUT 3*=4",
	put: "PUT 3*=4*",
	dot: "PUT 3.=4.",
	star: "PUT 3.*=4*",
	partial: "PUT 3.=",
})) {
	const batchText = "export const first = 0;\n// second\n// third\n// fourth\n";
	const wrongOperation = wrong.startsWith("PUT") ? `${wrong}\n// keep` : wrong;
	run(
		`syntax-${key}`,
		same(batchText),
		[edit(batchText, `PUT 1\nexport const first = 1;\n${wrongOperation}`)],
		same(batchText),
	);
}
const wrongCut = "CUT 1\nreplacement instead of CUT";
run("cut-body", same(one), [edit(one, wrongCut)], same(one));

run("wrong_tag", same(one), [code(one, [{ old: "0", new: "1" }], { tag: "F0F0" })], same(one));

assert.equal(reports.length, 25);
assert.equal(new Set(reports.map((row) => row.name)).size, 25);
const solved = reports.filter((item) => item.passed).length;
const medianMs = reports.map((row) => row.ms).sort((a, b) => a - b)[12];
console.log(JSON.stringify({ solved, attempted: reports.length, medianMs, cases: reports }, null, 2));
if (solved !== reports.length) process.exitCode = 1;
