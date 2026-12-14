// Behavioral test of the tests a coding agent left in the workspace.
// Run only on a project you trust. Each probe is an independent Node process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const project = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Supply a folder containing csv.mjs and csv.test.mjs");
const probes = {
	"trim-fields": "return parse(text).map(row=>row.map(value=>value.trim()));",
	"drop-empty-fields": "return parse(text).map(row=>row.filter(Boolean));",
	"split-quoted-commas": 'return parse(text).map(row=>row.flatMap(value=>value.split(",")));',
	"drop-escaped-quotes": "return parse(text).map(row=>row.map(value=>value.replaceAll('\"','')));",
	"normalize-field-crlf": 'return parse(text.replaceAll("\\r\\n","\\n"));',
	"retain-bom":
		'if(!text.startsWith("\\ufeff")) return parse(text);const rows=parse(text);if(rows.length)rows[0][0]="\\ufeff"+rows[0][0];return rows;',
	"empty-record": 'return text===""?[[""]]:parse(text);',
	"extra-final-record": 'const rows=parse(text);if(text.endsWith("\\n"))rows.push([""]);return rows;',
	"skip-blank-records": 'return parse(text).filter(row=>row.length!==1 || row[0]!=="");',
	"wrong-exception": 'try{return parse(text)}catch{throw new TypeError("invalid CSV")}',
	"accept-invalid": "try{return parse(text)}catch{return []}",
	"ascii-only": 'return parse(text).map(row=>row.map(value=>value.replace(/[^\\x00-\\x7f]/g,"?")));',
};

function execute(cwd, args) {
	const result = spawnSync(process.execPath, args, {
		cwd,
		encoding: "utf8",
		timeout: 12000,
		killSignal: "SIGKILL",
		env: { LANG: "en_US.UTF-8", PATH: process.env.PATH, HOME: cwd, NO_COLOR: "1", TZ: "UTC" },
	});
	if (result.error || result.signal || result.status === null) throw result.error ?? new Error("Probe interrupted");
	return result;
}

function measure(body) {
	const cwd = mkdtempSync(join(tmpdir(), "bedrock-csv-"));
	try {
		copyFileSync(join(project, "csv.mjs"), join(cwd, "impl.mjs"));
		copyFileSync(join(project, "csv.test.mjs"), join(cwd, "csv.test.mjs"));
		writeFileSync(
			join(cwd, "csv.mjs"),
			`import {parseCsv as parse} from "./impl.mjs";\nexport function parseCsv(text){${body}}\nexport default parseCsv;\n`,
		);
		const judged = execute(cwd, [join(import.meta.dirname, "fixtures", "csv-judge.mjs"), cwd]);
		const tests = execute(cwd, ["--test", "--test-timeout=5000", "csv.test.mjs"]);
		const summary = /\bpass ([1-9]\d*)/m.test(tests.stdout);
		const failed = /\bfail [1-9]\d*/m.test(tests.stdout);
		return {
			valid: judged.status === 0 && judged.stdout.includes("round-trip rows passed"),
			accepted: tests.status === 0 && summary,
			caught: tests.status === 1 && failed && !/testTimeoutFailure|test failed to run/.test(tests.stdout),
		};
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

const control = measure("return parse(text)");
assert(
	control.valid && control.accepted,
	"The unchanged implementation or its own tests failed the control. No mutation score.",
);
const outcomes = {};
for (const [name, body] of Object.entries(probes)) {
	const probe = measure(body);
	assert(!probe.valid, `The external judge missed ${name}. No score.`);
	assert(probe.caught || probe.accepted, `Ambiguous test result for ${name}. No score.`);
	outcomes[name] = probe.caught;
}
const detected = Object.values(outcomes).filter(Boolean).length;
console.log(JSON.stringify({ detected, total: Object.keys(outcomes).length, outcomes }, null, 2));
