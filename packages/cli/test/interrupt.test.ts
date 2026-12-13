import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { watchInterrupt } from "../src/interrupt.ts";

it("requires two signals on a terminal and removes the listener after the command", () => {
	const signals = new EventEmitter();
	const cancel = vi.fn();
	const warn = vi.fn();
	vi.useFakeTimers();
	const stop = watchInterrupt(cancel, true, signals, warn);
	try {
		signals.emit("SIGINT");
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("Ctrl+C again"));
		vi.advanceTimersByTime(1501);
		signals.emit("SIGINT");
		expect(cancel).not.toHaveBeenCalled();
		signals.emit("SIGINT");
		signals.emit("SIGINT");
		expect(cancel).toHaveBeenCalledTimes(1);
	} finally {
		stop();
		vi.useRealTimers();
	}
	expect(signals.listenerCount("SIGINT")).toBe(0);
});

it("cancels non-interactive work on the first signal", () => {
	const signals = new EventEmitter();
	const cancel = vi.fn();
	const stop = watchInterrupt(cancel, false, signals);
	signals.emit("SIGINT");
	stop();
	expect(cancel).toHaveBeenCalledTimes(1);
});
