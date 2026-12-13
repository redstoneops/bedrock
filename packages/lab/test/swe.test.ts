import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadSuite } from "../src/index.ts";

// Controls live outside the task checkout. They establish that the contract is
// achievable and that the external checks add coverage beyond visible examples.
interface Controls {
	narrow: Record<string, string>;
	general: Record<string, string>;
}

const controls: Record<string, Controls> = {
	"ndjson-stream": {
		narrow: {
			"decoder.cjs": String.raw`
module.exports = class {
  pending = ''
  push(chunk) {
    const lines = (this.pending + chunk.toString()).split('\n')
    this.pending = lines.pop()
    return lines.filter(Boolean).map(line => JSON.parse(line))
  }
  end() { return this.pending ? [JSON.parse(this.pending)] : [] }
}`,
		},
		general: {
			"decoder.cjs": String.raw`
module.exports = class {
  pending = Buffer.alloc(0)
  line = 0
  push(chunk) {
    const data = Buffer.concat([this.pending, chunk])
    const output = []
    let begin = 0
    for (let i = 0; i < data.length; i++) {
      if (data[i] !== 10) continue
      const row = data.toString('utf8', begin, i)
      begin = i + 1
      this.line++
      if (!row.trim()) continue
      try { output.push(JSON.parse(row)) }
      catch (error) { error.lineNumber = this.line; throw error }
    }
    this.pending = data.subarray(begin)
    return output
  }
  end() { return this.push(Buffer.from('\n')) }
}`,
		},
	},
	"release-plan": {
		narrow: {
			"planner.cjs": "module.exports = items => items.sort((a,b) => a.deps.length-b.deps.length).map(x => x.name)",
		},
		general: {
			"planner.cjs": `
module.exports = items => {
  const pending = new Map(items.map(({name,deps}) => [name,deps]))
  const plan = []
  while (pending.size) {
    const names = [...pending.keys()].sort()
    const ready = names.find(name => pending.get(name).every(dep => !pending.has(dep)))
    if (!ready) throw Object.assign(new Error(), {code: 'CYCLE', blocked: names})
    plan.push(ready)
    pending.delete(ready)
  }
  return plan
}`,
			"release.cjs": `
const plan = require('./planner.cjs')
try { console.log(JSON.stringify(plan(JSON.parse(require('node:fs').readFileSync(0,'utf8'))))) }
catch (e) { console.error(JSON.stringify(e.blocked)); process.exitCode = 2 }`,
		},
	},
	"async-pool": {
		narrow: {
			"pool.cjs": `
module.exports = async (items, cap, fn) => {
  if (!Number.isInteger(cap) || cap < 1) throw new RangeError()
  const results = []
  for (let i = 0; i < items.length; i += cap) {
    results.push(...await Promise.all(items.slice(i,i+cap).map((item,j) => fn(item,i+j))))
  }
  return results
}`,
		},
		general: {
			"pool.cjs": `
module.exports = async (items, cap, fn) => {
  if (!Number.isInteger(cap) || cap < 1) throw new RangeError()
  const results = []
  let next = 0
  let stopped = false
  async function run() {
    while (!stopped && next < items.length) {
      const i = next++
      try { results[i] = await fn(items[i], i) }
      catch (error) { stopped = true; throw error }
    }
  }
  await Promise.all(Array.from({length: Math.min(items.length,cap)}, run))
  return results
}`,
		},
	},
};

function check(cwd: string, file: string, expected: number): void {
	const result = spawnSync(process.execPath, [file], { cwd, encoding: "utf8", timeout: 10_000 });
	expect(result.error).toBeUndefined();
	expect(result.status, result.stderr).toBe(expected);
}

describe("Bedrock SWE fixtures", () => {
	const suite = loadSuite(join(import.meta.dirname, "../../../evals/bedrock-swe/suite.json"));
	it.each(suite.tasks)("discriminates broken, narrow and general fixes for $id", (task) => {
		const workspace = mkdtempSync(join(tmpdir(), "bedrock-swe-"));
		onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
		expect(task.gate).toEqual(["node test.cjs"]);
		expect(task.holdout).toEqual(["node holdout.js"]);
		const { narrow, general } = controls[task.id];
		for (const [name, files, visible, independent] of [
			["initial", {}, 1, 1],
			["narrow", narrow, 0, 1],
			["general", general, 0, 0],
		] as const) {
			const dir = join(workspace, name);
			cpSync(task.fixture!, dir, { recursive: true });
			for (const [file, source] of Object.entries(files)) writeFileSync(join(dir, file), source);
			check(dir, "test.cjs", visible);
			check(dir, "holdout.js", independent);
		}
	});
});
