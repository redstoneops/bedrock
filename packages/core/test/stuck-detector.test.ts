import { describe, expect, it } from "vitest";
import { normalizeError, StuckDetector } from "../src/index.ts";

describe("normalizeError", () => {
	it("normalizes volatile numbers, hex addresses and hashes", () => {
		const a = normalizeError("TypeError at line 42 (0x7fff12a4) commit deadbeef1234");
		const b = normalizeError("TypeError at line 99 (0x0000cafe) commit cafebabe5678");
		expect(a).toBe(b);
	});
});

describe("StuckDetector", () => {
	it("detects exact consecutive repeats and steers before stopping", () => {
		const detector = new StuckDetector({ repeatThreshold: 3, maxInterventions: 1 });
		detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "fail" });
		detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "fail" });
		expect(detector.evaluate(0, 2).action).toBe("ok");

		detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "fail" });
		const first = detector.evaluate(0, 3);
		expect(first.action).toBe("steer");
		if (first.action === "steer") {
			expect(first.signal.kind).toBe("exact_repeat");
			expect(first.signal.steer).toContain("exact_repeat");
		}
		expect(detector.interventions).toBe(1);

		// Repeating again after exhausting maxInterventions escalates to stop.
		for (let i = 0; i < 3; i++) {
			detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "fail" });
		}
		const second = detector.evaluate(0, 6);
		expect(second.action).toBe("stop");
		if (second.action === "stop") expect(second.signal.kind).toBe("exact_repeat");
	});

	it("detects repeated normalized errors even when command arguments vary", () => {
		const detector = new StuckDetector({ errorThreshold: 3, maxInterventions: 2 });
		detector.record({
			tool: "bash",
			args: { command: "node a.js" },
			ok: false,
			output: "ReferenceError: foo at line 10",
		});
		detector.record({
			tool: "bash",
			args: { command: "node b.js" },
			ok: false,
			output: "ReferenceError: foo at line 25",
		});
		detector.record({
			tool: "bash",
			args: { command: "node c.js" },
			ok: false,
			output: "ReferenceError: foo at line 88",
		});
		const signal = detector.detect(0);
		expect(signal?.kind).toBe("repeated_error");
		expect(signal?.steer).toContain("repeated_error");
	});

	it("detects A-B-A-B and A-B-C-A-B-C oscillations", () => {
		const detector = new StuckDetector({ maxInterventions: 2 });
		detector.record({ tool: "read", args: { path: "a.ts" }, ok: true });
		detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "err1" });
		detector.record({ tool: "read", args: { path: "a.ts" }, ok: true });
		detector.record({ tool: "bash", args: { command: "npm test" }, ok: false, output: "err2" });
		expect(detector.detect(0)?.kind).toBe("oscillation");

		const d3 = new StuckDetector({ maxInterventions: 2 });
		for (let r = 0; r < 2; r++) {
			d3.record({ tool: "read", args: { path: "x.ts" }, ok: true });
			d3.record({ tool: "edit", args: { path: "x.ts", n: 1 }, ok: true });
			d3.record({ tool: "bash", args: { command: "test" }, ok: true });
		}
		expect(d3.detect(0)?.kind).toBe("oscillation");
	});

	it("detects single-file edit thrashing and resets after a passing check", () => {
		const detector = new StuckDetector({ thrashThreshold: 4, maxInterventions: 2 });
		for (let i = 0; i < 3; i++) {
			detector.record({ tool: "edit", args: { path: "src/app.ts", n: i }, ok: true });
		}
		expect(detector.detect(0)).toBeUndefined();
		detector.record({ tool: "checks", args: {}, ok: true });
		for (let i = 3; i < 6; i++) {
			detector.record({ tool: "edit", args: { path: "src/app.ts", n: i }, ok: true });
		}
		expect(detector.detect(0)).toBeUndefined();
		detector.record({ tool: "edit", args: { path: "src/app.ts", n: 6 }, ok: true });
		expect(detector.detect(0)?.kind).toBe("file_thrash");
	});

	it("detects no-progress stalls and computes sliding-window repeat ratio", () => {
		const detector = new StuckDetector({ stallTurns: 10, windowSize: 10 });
		expect(detector.detect(9)).toBeUndefined();
		expect(detector.detect(10)?.kind).toBe("no_progress");

		for (let i = 0; i < 8; i++) detector.record({ tool: "read", args: { path: `f${i}.ts` }, ok: true });
		expect(detector.recentRepeatRatio()).toBe(0);
		detector.record({ tool: "read", args: { path: "f0.ts" }, ok: true });
		detector.record({ tool: "read", args: { path: "f1.ts" }, ok: true });
		expect(detector.recentRepeatRatio()).toBeCloseTo(0.2);
	});
});
