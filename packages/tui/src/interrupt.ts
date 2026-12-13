// A confirmation belongs to one action. An interrupt must never carry over into
// quitting an idle app because a turn finished between key presses.
type Action = "interrupt" | "quit" | "cancel";

export class InterruptConfirmation {
	#action?: Action;
	#timer?: ReturnType<typeof setTimeout>;
	#notify: (hint?: string) => void;

	constructor(notify: (hint?: string) => void) {
		this.#notify = notify;
	}

	press(action: Action): boolean {
		const confirmed = this.#action === action;
		this.reset();
		if (confirmed) return true;
		this.#action = action;
		this.#notify(`Press Ctrl+C again to ${action} (1.5s)`);
		this.#timer = setTimeout(() => this.reset(), 1500);
		this.#timer.unref?.();
		return false;
	}

	reset(): void {
		if (!this.#action) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#action = undefined;
		this.#notify();
	}
}
