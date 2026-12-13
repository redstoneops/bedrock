// Offline stress case for the /tools formatter. Timing is informative. Row parity is required.
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { createId } from "@bedrock/protocol";
import { toolDetails } from "../src/tool-cards.ts";
import { MissionView } from "../src/view.ts";

const startedAt = "2026-03-01T12:00:00Z";
const epoch = Date.parse(startedAt);

function history() {
	const view = new MissionView();
	const workerId = createId("worker");
	const missionId = createId("mission");
	for (let i = 0; i < 300; i++) {
		view.apply({
			type: "tool_call",
			missionId,
			at: startedAt,
			card: {
				workerId,
				toolCallId: String(i),
				name: "bash",
				label: "$ node --test",
				args: {},
				status: i === 299 ? "running" : "ok",
				startedAt,
				durationMs: i === 299 ? undefined : 109,
				preview: Array.from(
					{ length: 40 },
					(_, j) => `pass case ${i}.${j} – check for duplicate records by date and account ID`,
				),
			},
		});
	}
	return view;
}

let expected: string[] | undefined;
for (const reuse of [false, true, true, false]) {
	const view = history();
	const times: number[] = [];
	const digests: string[] = [];
	for (let frame = 0; frame < 8; frame++) {
		// Fresh objects disable per-card reuse while keeping all rendered fields identical.
		if (!reuse) for (const line of view.conversation) if (line.card) line.card = { ...line.card };
		const start = performance.now();
		const rows = toolDetails(view, "", 74, epoch + frame * 1000);
		times.push(Number((performance.now() - start).toFixed(2)));
		digests.push(createHash("sha256").update(rows.join("\n")).digest("hex"));
	}
	if (expected) assert.deepEqual(digests, expected);
	else expected = digests;
	console.log(JSON.stringify({ reuse, elapsedMs: times }));
}
console.log("All eight frame digests matched in all four blocks.");
