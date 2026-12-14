// Modal cancellation and cooked-terminal SIGINT keep their own two-press confirmation.
// Only a foreground draft can progress from clearing text to leaving the app.
type Action = "interrupt" | "quit" | "cancel";

export class InterruptConfirmation {
	#action?: Action | "editor";
	#count = 0;
	#timer?: ReturnType<typeof setTimeout>;
	#notify: (hint?: string) => void;

	constructor(notify: (hint?: string) => void) {
		this.#notify = notify;
	}

	press(action: Action): boolean {
		if (this.#action === action) {
			this.reset();
			return true;
		}
		this.#arm(action, `Press Ctrl+C again to ${action} (1.5s)`);
		return false;
	}

	pressEditor(): "hint" | "clear" | "quit" {
		const count = this.#action === "editor" ? this.#count + 1 : 1;
		if (count === 4) {
			this.reset();
			return "quit";
		}
		const hint =
			count === 1
				? "Press Ctrl+C again to clear text"
				: count === 2
					? "Text cleared · Ctrl+C ×2 to quit"
					: "Press Ctrl+C again to quit";
		this.#arm("editor", `${hint} (1.5s)`, count);
		return count === 2 ? "clear" : "hint";
	}

	#arm(action: Action | "editor", hint: string, count = 1): void {
		clearTimeout(this.#timer);
		this.#action = action;
		this.#count = count;
		this.#notify(hint);
		this.#timer = setTimeout(() => this.reset(), 1500);
		this.#timer.unref?.();
	}

	reset(): void {
		if (!this.#action) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#action = undefined;
		this.#count = 0;
		this.#notify();
	}
}
