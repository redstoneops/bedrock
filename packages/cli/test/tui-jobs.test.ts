import { BackgroundTasks } from "@bedrock/core";
import { MissionApp, VirtualTerminal } from "@bedrock/tui";
import { expect, it } from "vitest";
import { showJobs } from "../src/tui-jobs.ts";

function launch(jobs: BackgroundTasks) {
	jobs.start("bash", "watch compiler", async (signal, write) => {
		write("\x1b[31mwatching\x1b[0m\n");
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		return { content: [{ type: "text", text: "done" }], details: undefined };
	});
}

it("follows a job and stops it between turns without submitting a prompt", async () => {
	const jobs = new BackgroundTasks();
	const terminal = new VirtualTerminal(100, 28);
	const prompts: string[] = [];
	const app: MissionApp = new MissionApp({
		terminal,
		tickMs: 0,
		layout: "chat",
		onSubmit: (text) => prompts.push(text),
		onCommand: (name, args) => name === "jobs" && showJobs(app, [jobs], args),
	});
	app.start();
	const submit = (line: string) => {
		for (const char of line) terminal.type(char);
		terminal.type("\r");
	};
	try {
		launch(jobs);
		submit("/jobs");
		expect(app.view.panel?.lines.join("\n")).toContain("1 running");
		submit("/jobs task-1");
		expect(app.view.panel?.lines).toContain("watching");
		submit("/jobs stop task-1");
		const final = await jobs.control({ action: "wait", id: "task-1", timeoutMs: 500 });
		expect(final.details).toMatchObject({ status: "cancelled" });
		expect(prompts).toHaveLength(0);
	} finally {
		app.stop();
		await jobs.close();
	}
});

it("never stops a different worker's task with the same local ID", async () => {
	const first = new BackgroundTasks();
	const second = new BackgroundTasks();
	const app = new MissionApp({ terminal: new VirtualTerminal(100, 28), tickMs: 0 });
	app.start();
	try {
		launch(first);
		launch(second);
		showJobs(app, [first, second], "");
		const id = app.view.panel?.lines.join("\n").match(/w\d+\/task-1/)?.[0];
		expect(id).toBeTruthy();
		showJobs(app, [first, second], "stop task-1");
		await Promise.resolve();
		expect(first.list()[0].status).toBe("running");
		expect(second.list()[0].status).toBe("running");
		showJobs(app, [second, first], `stop ${id}`);
		// The newest entry in the panel belongs to the second worker.
		const stopped = await second.control({ action: "wait", id: "task-1", timeoutMs: 400 });
		expect(stopped.details).toMatchObject({ status: "cancelled" });
		expect(first.list()[0].status).toBe("running");
	} finally {
		app.stop();
		await Promise.all([first.close(), second.close()]);
	}
});
