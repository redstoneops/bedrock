// Open-ended work can record observations without turning a worker's own commands
// into the independent checks that authorize a verified delivery.
import type { CandidateView, Gate, ProofOfWork } from "@bedrock/protocol";

type Review = NonNullable<ProofOfWork["review"]>;

// Only retain exact, known commands. A shell line can contain private data,
// heredocs, credentials or unrelated actions after a successful test.
const checks = [
	"lake build",
	"node --test",
	"node test.js",
	"node test.cjs",
	"node test.mjs",
	"node check.js",
	"node check.cjs",
	"node check.mjs",
	"npm run lint",
	"npm run type-check",
	"pnpm run check",
	"pnpm run build",
	"pnpm run lint",
	"pnpm run typecheck",
	"npx vitest run",
	"bun run check",
	"cargo check",
	"cargo clippy",
	"make check",
	"ruff check .",
	"uv run ruff check .",
	"python -m pytest",
	"python -m pytest -q",
	"python3 -m unittest",
	"npm test",
	"npm run test",
	"npm run check",
	"npm run build",
	"npm run typecheck",
	"pnpm test",
	"pnpm run test",
	"yarn test",
	"bun test",
	"cargo test",
	"cargo build",
	"go test ./...",
	"go build ./...",
	"make test",
	"zig build test",
	"pytest",
	"pytest -q",
	"uv run pytest",
	"uv run pytest -q",
	"python3 -m pytest",
	"python3 -m pytest -q",
];

/** Only explicitly listed, single, standalone commands can create a test reminder. */
export function recognizedCheck(command: unknown): string | undefined {
	if (typeof command !== "string") return;
	const normalized = command.trim();
	return checks.includes(normalized) ? normalized : undefined;
}

export function observeChecks() {
	const commands = new Map<string, { exitCode: number; attempts: number }>();
	return {
		record(command: unknown, exitCode: unknown) {
			const normalized = recognizedCheck(command);
			if (normalized && typeof exitCode === "number" && Number.isInteger(exitCode))
				commands.set(normalized, { exitCode, attempts: (commands.get(normalized)?.attempts ?? 0) + 1 });
		},
		review(candidate: CandidateView): Review {
			const observed = Array.from(commands, ([command, { exitCode, attempts }]) => ({
				command,
				exitCode,
				...(attempts > 1 ? { attempts } : {}),
			}));
			return {
				summary: candidate.summary,
				files: [...candidate.gate.integrity.changedPaths],
				...(observed.length ? { commands: observed } : {}),
			};
		},
	};
}

/** An unverified draft may reach the user's checkout, never the publication path. */
export function canReview(candidate: CandidateView, gate: Gate): boolean {
	const result = candidate.gate;
	return (
		gate.checks.length === 0 &&
		gate.userSupplied.length === 0 &&
		Boolean(candidate.summary.trim() && candidate.treeHash) &&
		result.treeHash === candidate.treeHash &&
		result.gateId === gate.id &&
		result.integrity.clean &&
		!result.integrity.protectedTouched.length &&
		!result.invariantViolations.length &&
		!result.unverifiedReason
	);
}
