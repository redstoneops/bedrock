import type { EventEmitter } from "node:events";
import { InterruptConfirmation } from "@bedrock/tui";
import { isInteractive } from "./runtime.ts";

/** In cooked terminal mode Ctrl+C arrives as SIGINT. Pipes and CI keep one-signal cancellation. */
export function watchInterrupt(
	cancel: () => void,
	interactive = isInteractive(),
	source: EventEmitter = process,
	warn = (text: string) => process.stderr.write(`\n${text}\n`),
): () => void {
	const confirmation = new InterruptConfirmation((hint) => {
		if (hint) warn(hint);
	});
	let stopped = false;
	const listener = () => {
		if (stopped || (interactive && !confirmation.press("interrupt"))) return;
		stopped = true;
		if (interactive) warn("Interrupt requested. Waiting for the current step to stop.");
		cancel();
	};
	source.on("SIGINT", listener);
	return () => {
		source.off("SIGINT", listener);
		confirmation.reset();
	};
}
