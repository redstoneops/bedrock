import { Input, isKeyRepeat, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import { fit, wrap } from "./columns.ts";
import { AMBER, BOLD, CYAN, GRAY, paint, REDSTONE } from "./style.ts";
import { toolText } from "./tool-cards.ts";

export type SideQuestion = (question: string, signal: AbortSignal) => Promise<string>;

export class BtwPopup {
	readonly capturesViewportInput = true;
	readonly #input = new Input({ prompt: "› ", placeholder: "Ask about the current task…" });
	readonly #stop = new AbortController();
	readonly #height: () => number;
	readonly #close: () => void;
	readonly #render: () => void;
	#timer?: ReturnType<typeof setTimeout>;
	#question = "";
	#response?: string;
	#failed = false;
	#offset = 0;
	#last = 0;
	#page = 1;

	constructor(height: () => number, render: () => void, close: () => void, ask: SideQuestion) {
		this.#height = height;
		this.#close = close;
		this.#render = render;
		this.#input.onSubmit = (text) => this.submit(text, ask);
	}
	get focused() {
		return this.#input.focused;
	}
	set focused(value: boolean) {
		this.#input.focused = value;
	}
	get pending() {
		return !!this.#question && this.#response === undefined;
	}
	submit(text: string, ask: SideQuestion) {
		if (!text.trim() || this.#question) return;
		this.#question = text.trim();
		this.#render();
		void ask(this.#question, this.#stop.signal).then(
			(answer) => this.#settle(answer.trim() || "(no answer)", false),
			(error) => this.#settle(error instanceof Error ? error.message : "No reply available", true),
		);
	}
	#settle(text: string, failed: boolean) {
		if (this.#stop.signal.aborted) return;
		this.#response = text;
		this.#failed = failed;
		this.#render();
	}
	dispose() {
		clearTimeout(this.#timer);
		this.#stop.abort();
	}
	invalidate() {
		this.#input.invalidate();
	}
	scroll(delta: number) {
		this.#offset = Math.min(this.#last, Math.max(0, this.#offset + delta));
		this.#render();
	}
	handleInput(data: string) {
		if (matchesKey(data, "escape")) {
			if (isKeyRepeat(data)) return;
			if (this.#timer) {
				this.#close();
				return;
			}
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#render();
			}, 1600);
			this.#timer.unref?.();
			this.#render();
			return;
		}
		clearTimeout(this.#timer);
		this.#timer = undefined;
		if (!this.#question) {
			if (matchesKey(data, "ctrl+k") || matchesKey(data, "super+k")) this.#input.setValue("");
			else this.#input.handleInput(data);
		} else if (matchesKey(data, "up")) this.scroll(-1);
		else if (matchesKey(data, "down")) this.scroll(1);
		else if (matchesKey(data, "pageUp")) this.scroll(-this.#page);
		else if (matchesKey(data, "pageDown")) this.scroll(this.#page);
		else if (matchesKey(data, "home")) this.scroll(-this.#last);
		else if (matchesKey(data, "end")) this.scroll(this.#last);
		this.#render();
	}
	render(width: number): string[] {
		const inner = Math.max(1, width - 4);
		const frame = (text: string) => paint(text, REDSTONE);
		const row = (text: string) => frame("│ ") + fit(text, inner) + frame(" │");
		const title = fit(" ◆ BTW  ·  Side question ", Math.min(25, Math.max(0, width - 2))).trimEnd();
		const lines: string[] = [];
		if (!this.#question) lines.push(...this.#input.render(inner));
		else {
			lines.push(...wrap(toolText(this.#question), inner).map((s) => paint(s, BOLD + CYAN)), "");
			if (this.#response === undefined) lines.push(paint("Waiting for a reply…", AMBER));
			else
				for (const line of this.#response.split("\n"))
					for (const part of wrap(toolText(line), inner)) lines.push(this.#failed ? paint(part, AMBER) : part);
		}
		this.#page = Math.max(1, Math.min(16, this.#height() - 7));
		this.#last = Math.max(0, lines.length - this.#page);
		this.#offset = Math.min(this.#last, this.#offset);
		const hint = this.#timer
			? "Esc again to close"
			: this.#last
				? `Esc ×2 close · ↑↓ scroll  ${this.#offset + 1}/${this.#last + 1}`
				: this.#question
					? "Esc ×2 close"
					: "Esc ×2 close · Enter ask";
		return [
			frame(`╭${title}${"─".repeat(Math.max(0, width - 2 - visibleWidth(title)))}╮`),
			...lines.slice(this.#offset, this.#offset + this.#page).map(row),
			row(paint(hint, this.#timer ? AMBER : GRAY)),
			frame(`╰${"─".repeat(Math.max(0, width - 2))}╯`),
		].map((line) => fit(line, width));
	}
}
