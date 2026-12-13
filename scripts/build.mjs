// External imports need sibling declarations first. Development still resolves
// the bedrock-source condition independently of any previous build.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const packages = join(root, "packages");
const tsc = join(root, "node_modules", "typescript", "bin", "tsc");
const workspaces = readdirSync(packages, { withFileTypes: true })
	.filter((dir) => dir.isDirectory())
	.map((dir) => dir.name);
const built = new Set();

function build(name, stack = []) {
	if (built.has(name)) return;
	if (!workspaces.includes(name)) throw new Error(`Unknown workspace: ${name}`);
	if (stack.includes(name)) throw new Error(`Dependency cycle: ${[...stack, name].join(" -> ")}`);
	const cwd = join(packages, name);
	const { dependencies } = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
	for (const dependency of Object.keys(dependencies ?? {})) {
		if (dependency.startsWith("@bedrock/")) build(dependency.slice("@bedrock/".length), [...stack, name]);
	}
	execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noEmitOnError"], { cwd, stdio: "inherit" });
	built.add(name);
}

const targets = process.argv.slice(2);
if (!targets.length) {
	execFileSync(process.execPath, [tsc, "--noEmit", "-p", "tsconfig.json"], { cwd: root, stdio: "inherit" });
	targets.push(...workspaces);
}
for (const name of targets) build(name);
console.log(`Built ${built.size} workspaces including ${targets.join(", ")}.`);
