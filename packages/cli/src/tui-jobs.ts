import type { BackgroundTasks } from "@bedrock/core";
import type { MissionApp } from "@bedrock/tui";

const aliases = new WeakMap<BackgroundTasks, string>();
let serial = 0;

// Worker-local task IDs can collide. Never renumber a running job when another worker exits.
function prefix(jobs: BackgroundTasks): string {
	if (!aliases.has(jobs)) aliases.set(jobs, `w${++serial}/`);
	return aliases.get(jobs) ?? "";
}

const marks = { running: "◌", completed: "✓", failed: "×", cancelled: "■" };

export function showJobs(app: MissionApp, groups: BackgroundTasks[], args: string): true {
	const entries = () =>
		groups.flatMap((jobs) => {
			const owner = app.view.layout === "mission" ? prefix(jobs) : "";
			return jobs.list().map((row) => ({ row, jobs, key: owner + row.id }));
		});
	const parts = args.trim().split(/\s+/);
	const stop = parts[0] === "stop";
	const id = stop ? parts[1] : parts[0];
	const matches = id ? entries().filter(({ row, key }) => key === id || id === row.id) : [];
	if ((stop && !id) || parts.length > (stop ? 2 : 1) || (id && matches.length !== 1)) {
		app.note("Use /jobs, /jobs <id> or /jobs stop <id>. Use the full worker prefix if IDs overlap.");
		return true;
	}
	const selected = matches[0];
	if (stop && selected && !selected.jobs.stop(selected.row.id)) {
		app.note(`${selected.key} is already stopping or finished.`);
	}
	app.showJobPanel(`◈  BACKGROUND JOBS${selected ? `   /   ${selected.key}` : ""}`, () => {
		const jobs = entries().filter((job) => !selected || selected.key === job.key);
		const running = jobs.filter((job) => job.row.status === "running").length;
		const lines = selected ? [] : [`${running} running   ·   ${jobs.length - running} finished`, ""];
		if (!jobs.length)
			lines.push("No background jobs. Ask Bedrock to run a command or delegate work in the background.");
		for (const { row, key, jobs: owner } of jobs.reverse()) {
			const seconds = ((row.finishedAt ?? Date.now()) - row.startedAt) / 1000;
			const exit = row.exitCode === undefined ? "" : `   ·   exit ${row.exitCode}`;
			lines.push(
				`${marks[row.status]}  ${key}   ·   ${row.kind}   ·   ${row.status}   ·   ${seconds.toFixed(1)}s${exit}`,
				`   ${row.label}`,
				"",
			);
			if (selected) {
				const output = owner.output(row.id) || "(no output yet)";
				lines.push(...output.split("\n"));
				if (row.artifact) lines.push(`Full output in ${row.artifact}`);
			}
		}
		if (!selected) lines.push("/jobs <id>   Follow output      /jobs stop <id>   Cancel");
		return { lines, running: running > 0 };
	});
	return true;
}
