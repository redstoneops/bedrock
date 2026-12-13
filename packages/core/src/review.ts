// Open-ended work can record observations without turning a worker's own commands
// into the independent checks that authorize a verified delivery.
import type { CandidateView, Gate, ProofOfWork } from "@bedrock/protocol";

type Review = NonNullable<ProofOfWork["review"]>;

// Only retain exact, known commands. A shell line can contain private data,
// heredocs, credentials or unrelated actions after a successful test.
const checks = [
	"lake build",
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

export function observeChecks() {
	const commands = new Map<string, number>();
	return {
		record(command: unknown, exitCode: unknown) {
			if (typeof command !== "string" || typeof exitCode !== "number" || !Number.isInteger(exitCode)) return;
			const normalized = command.trim();
			if (checks.includes(normalized)) commands.set(normalized, exitCode);
		},
		review(candidate: CandidateView): Review {
			return {
				summary: candidate.summary,
				files: [...candidate.gate.integrity.changedPaths],
				...(commands.size
					? { commands: Array.from(commands, ([command, exitCode]) => ({ command, exitCode })) }
					: {}),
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
