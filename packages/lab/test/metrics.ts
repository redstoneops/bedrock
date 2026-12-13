// Reproducible input shapes for profiling computeMetrics on saved histories.
// Timings are observations. Correctness is checked separately in lab.test.ts.
import { type AttemptResult, computeMetrics } from "../src/bench.ts";

const rows = [];
for (const [tasks, repeats, batch] of [
	[32, 1, 200],
	[32, 8, 15],
	[32, 64, 2],
	[8, 512, 1],
	[1, 4096, 1],
]) {
	const attempts = Array.from(
		{ length: tasks * repeats },
		(_, index): AttemptResult => ({
			taskId: `task_${index % tasks}`,
			finalState: index % 3 ? "failed" : "passed",
			holdoutPassed: index % 4 === 0,
			costUsd: 0.003,
			wallClockMs: 10,
			tokens: 23,
			turns: 1,
		}),
	);
	const timings: number[] = [];
	for (let sample = 0; sample < 13; sample++) {
		const start = performance.now();
		for (let i = 0; i < batch; i++) computeMetrics(attempts);
		const ms = (performance.now() - start) / batch;
		if (sample >= 4) timings.push(ms);
	}
	rows.push({ tasks, repeats, batch, medianMs: timings.sort((a, b) => a - b)[4] });
}
console.log(JSON.stringify({ runtime: process.version, rows }, null, 2));
