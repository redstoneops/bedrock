// Searchable dropdown using pi-tui's scrolling and selection behavior.

import {
	decodeKittyPrintable,
	matchesKey,
	type SelectItem,
	SelectList,
	type TuiMouseEvent,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { fit } from "./render.ts";
import { BOLD, GRAY, paint, REDSTONE, YELLOW } from "./style.ts";

const theme = {
	selectedPrefix: (text: string) => paint(text, REDSTONE),
	selectedText: (text: string) => paint(text, BOLD + REDSTONE),
	description: (text: string) => paint(text, GRAY),
	scrollInfo: (text: string) => paint(text, GRAY),
	noMatch: () => paint("  No matching options", GRAY),
};

export interface PickerOptions {
	allowCustom?: boolean;
	initialQuery?: string;
	interruptHint?: () => string | undefined;
}

export class Picker {
	readonly capturesViewportInput = true;
	#query = "";
	#list: SelectList;
	#title: string;
	#items: SelectItem[];
	#onPick: (value?: string) => void;
	#rows: number;
	#height: () => number;
	#allowCustom: boolean;
	#interruptHint?: () => string | undefined;
	#matches = 0;

	constructor(
		title: string,
		items: readonly SelectItem[],
		height: () => number,
		onPick: (value?: string) => void,
		options: PickerOptions = {},
	) {
		this.#title = title;
		this.#query = options.initialQuery?.slice(0, 120) ?? "";
		this.#items = [...items];
		this.#height = height;
		this.#rows = this.#visibleRows(false);
		this.#onPick = onPick;
		this.#allowCustom = options.allowCustom === true;
		this.#interruptHint = options.interruptHint;
		this.#list = this.#filteredList();
	}

	#visibleRows(narrow: boolean): number {
		// Borders, filter, scrolling counter and key hints. A narrow list adds a description row.
		return Math.max(1, Math.min(10, this.#height() - (narrow ? 6 : 5)));
	}

	#filteredList(previous?: string): SelectList {
		const rawQuery = this.#query.trim();
		const query = rawQuery.toLowerCase();
		const terms = query.split(/\s+/);
		const matches = this.#items.filter(({ value, label, description }) => {
			const haystack = `${value} ${label} ${description ?? ""}`.toLowerCase();
			return terms.every((term) => haystack.includes(term));
		});
		if (query) {
			const score = (item: SelectItem) => {
				const id = item.value.toLowerCase();
				const name = item.label.toLowerCase();
				if (id === query || name === query) return 0;
				if (id.startsWith(query) || name.startsWith(query)) return 1;
				return 2;
			};
			matches.sort((a, b) => score(a) - score(b));
		}
		this.#matches = matches.length;
		if (this.#allowCustom && rawQuery.length > 0 && !matches.some((item) => item.value.toLowerCase() === query)) {
			matches.push({
				value: rawQuery,
				label: `✎ Custom: "${rawQuery}"`,
				description: "Submit custom reply",
			});
		}
		const list = new SelectList(matches, this.#rows, theme, { minPrimaryColumnWidth: 20, maxPrimaryColumnWidth: 46 });
		if (previous !== undefined) {
			const index = matches.findIndex((item) => item.value === previous);
			if (index >= 0) list.setSelectedIndex(index);
		}
		list.onSelect = (item) => this.#onPick(item.value);
		list.onCancel = () => this.#onPick();
		return list;
	}

	render(width: number): string[] {
		const inner = Math.max(0, width - 2);
		const narrow = inner <= 40 && this.#height() >= 7;
		const rows = this.#visibleRows(narrow);
		if (this.#rows !== rows) {
			this.#rows = rows;
			this.#list = this.#filteredList(this.#list.getSelectedItem()?.value);
		}
		const title = `${fit(` ${this.#title}`, Math.max(0, inner - 1)).trimEnd()} `;
		const filterPrompt = this.#allowCustom ? "Search or type a reply" : "Type to search";
		const count = this.#query ? `${this.#matches} match${this.#matches === 1 ? "" : "es"}` : "";
		const extra = inner > 32 && count ? `${count}  ` : "";
		const prompt = fit(`  ${this.#query || filterPrompt}`, inner - extra.length);
		const selected = this.#list.getSelectedItem();
		const interrupt = this.#interruptHint?.();
		const hint = inner < 38 ? " ↑↓  Enter pick  Esc close" : " ↑↓ move   Enter select   Esc close";
		return [
			paint(`╭${title}${"─".repeat(Math.max(0, inner - visibleWidth(title)))}╮`, REDSTONE),
			`│${this.#query ? prompt : paint(prompt, GRAY)}${paint(extra, GRAY)}│`,
			...this.#list.render(inner).map((line) => `│${fit(line, inner)}│`),
			...(narrow && selected?.description ? [`│${fit(`  ${selected.description}`, inner)}│`] : []),
			`│${fit(interrupt ? paint(interrupt, YELLOW) : paint(hint + (this.#query && inner >= 53 ? "   Ctrl+U clear" : ""), GRAY), inner)}│`,
			paint(`╰${"─".repeat(inner)}╯`, REDSTONE),
		].map((line) => fit(line, width));
	}

	invalidate(): void {}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+c") || matchesKey(data, "escape")) this.#onPick();
		else if (matchesKey(data, "backspace") || matchesKey(data, "ctrl+u")) {
			this.#query = matchesKey(data, "ctrl+u") ? "" : Array.from(this.#query).slice(0, -1).join("");
			this.#list = this.#filteredList();
		} else {
			const text = decodeKittyPrintable(data) ?? data.replace(/^\x1b\[200~|\x1b\[201~$/g, "");
			if (text && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
				this.#query = (this.#query + text).slice(0, 120);
				this.#list = this.#filteredList();
			} else this.#list.handleInput(data);
		}
	}

	handleMouse(event: TuiMouseEvent) {
		return this.#list.handleMouse({ ...event, y: event.y - 2 });
	}
}
