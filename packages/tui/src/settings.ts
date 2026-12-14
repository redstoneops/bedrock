// Label/value layout inspired by Prime Agent's settings_menu and OMP's registry (MIT).
import { stripVTControlCharacters } from "node:util";
import { decodeKittyPrintable, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import { fit } from "./columns.ts";
import { AMBER, BOLD, GRAY, MINT, paint, REDSTONE, STEEL } from "./style.ts";

export interface SettingRow {
	id: string;
	label: string;
	scope: string;
	value: string;
	hint: string;
	choices?: readonly string[];
	range?: { min: number; max: number };
	locked?: boolean;
}

export interface SettingsChoice {
	id: string;
	value: string;
}

function clean(value: string): string {
	return stripVTControlCharacters(value)
		.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ")
		.trim();
}

/** Edits stay in the panel until Enter confirms them. Esc never touches a saved value. */
export class SettingsPanel {
	readonly capturesViewportInput = true;
	#rows: readonly SettingRow[];
	#layout: "chat" | "mission";
	#height: () => number;
	#hint: () => string | undefined;
	#close: (choice?: SettingsChoice) => void;
	#index = 0;
	#query = "";
	#edit?: string;
	#replace = false;

	constructor(
		rows: readonly SettingRow[],
		layout: "chat" | "mission",
		height: () => number,
		hint: () => string | undefined,
		close: (choice?: SettingsChoice) => void,
	) {
		this.#rows = rows;
		this.#layout = layout;
		this.#height = height;
		this.#hint = hint;
		this.#close = close;
	}

	invalidate(): void {}

	#valid(row: SettingRow) {
		const value = this.#edit;
		return (
			value === undefined ||
			!row.range ||
			(/^\d+$/.test(value) && Number(value) >= row.range.min && Number(value) <= row.range.max)
		);
	}

	get #filtered() {
		const query = this.#query.trim().toLowerCase();
		if (!query) return this.#rows;
		return this.#rows.filter((row) => `${row.id} ${row.label} ${row.scope}`.toLowerCase().includes(query));
	}

	handleInput(data: string): void {
		const rows = this.#filtered;
		const row = rows[this.#index];
		if (matchesKey(data, "escape")) {
			if (this.#edit === undefined) this.#close();
			else this.#edit = undefined;
			return;
		}
		const typed = decodeKittyPrintable(data) ?? data.replace(/^\x1b\[200~|\x1b\[201~$/g, "");
		if (this.#edit === undefined) {
			if (matchesKey(data, "backspace") || matchesKey(data, "ctrl+u")) {
				this.#query = matchesKey(data, "ctrl+u") ? "" : Array.from(this.#query).slice(0, -1).join("");
				this.#index = 0;
				return;
			}
			if (typed && !/[\p{Cc}\p{Bidi_Control}]/u.test(typed) && !(row?.range && /^\d+$/.test(typed))) {
				this.#query = (this.#query + typed).slice(0, 48);
				this.#index = 0;
				return;
			}
		}
		if (!row) return;
		const direction = matchesKey(data, "up") ? -1 : matchesKey(data, "down") ? 1 : 0;
		if (this.#edit === undefined && direction) {
			this.#index = (this.#index + direction + rows.length) % rows.length;
			return;
		}
		if (row.locked) return;
		if (matchesKey(data, "enter")) {
			if (this.#edit === undefined && (row.range || row.choices)) {
				this.#edit = row.value;
				this.#replace = true;
			} else if (this.#valid(row)) {
				const value = row.range ? String(Number(this.#edit)) : (this.#edit ?? row.value);
				if (this.#edit !== undefined && value === row.value) this.#edit = undefined;
				else this.#close({ id: row.id, value });
			}
			return;
		}
		const delta = matchesKey(data, "left") ? -1 : matchesKey(data, "right") ? 1 : -direction;
		const current = this.#edit ?? row.value;
		if (delta && row.choices?.length) {
			this.#edit = row.choices[(row.choices.indexOf(current) + delta + row.choices.length) % row.choices.length];
		} else if (row.range) {
			if (delta) {
				this.#edit = String(Math.min(row.range.max, Math.max(row.range.min, Number(current) + delta)));
				this.#replace = true;
			} else if (matchesKey(data, "backspace") || matchesKey(data, "ctrl+u")) {
				this.#edit = matchesKey(data, "ctrl+u") ? "" : current.slice(0, -1);
				this.#replace = false;
			} else {
				if (!/^\d+$/.test(typed)) return;
				this.#edit = ((this.#replace ? "" : (this.#edit ?? "")) + typed).slice(0, 8);
				this.#replace = false;
			}
		}
	}

	render(width: number): string[] {
		const inner = Math.max(0, width - 2);
		const rows = this.#filtered;
		const count = rows.length;
		const active = rows[this.#index];
		const editing = this.#edit !== undefined;
		const title = this.#query ? ` ◆ SETTINGS / ${this.#query}` : " ◆ SETTINGS";
		const layout = this.#layout === "chat" ? "QUICK" : "MISSION";
		const position = `${inner >= 35 ? `${layout}    ` : ""}${count ? this.#index + 1 : 0}/${count} `;
		const heading = fit(title, inner - visibleWidth(position)) + position;
		const height = Math.max(5, this.#height());
		const indent = inner > 45 ? "  " : " ";
		const space = height >= count + 7;
		const available = Math.max(1, height - (space ? 7 : 4));
		const start = Math.max(0, Math.min(count - available, this.#index - Math.floor(available / 2)));
		const scope = inner >= 55 ? 11 : 0;
		const primary = Math.min(22, Math.max(7, Math.floor((inner - scope) * 0.48)));
		const border = (line: string) => paint("│", REDSTONE) + fit(line, inner) + paint("│", REDSTONE);
		const lines = [paint(`╭${heading}╮`, BOLD + REDSTONE)];
		if (!active) {
			lines.push(
				border("  No matching settings"),
				border("  Ctrl+U clear  Esc close"),
				paint(`╰${"─".repeat(inner)}╯`, REDSTONE),
			);
			return lines.map((line) => fit(line, width));
		}
		if (space) {
			lines.push(
				border(""),
				border(
					paint(
						fit("   Preference", primary) + fit("Current", inner - primary - scope) + (scope ? "Scope" : ""),
						GRAY,
					),
				),
			);
		}
		for (let i = start; i < Math.min(count, start + available); i++) {
			const row = rows[i];
			const focus = i === this.#index;
			const key = `${fit(`${focus ? " › " : "   "}${row.label}`, primary - 1)} `;
			const value = focus && editing ? `‹ ${this.#edit || "_"} ›` : clean(row.value);
			const label = focus ? paint(key, BOLD + REDSTONE) : key;
			const tint = focus && editing ? BOLD + AMBER : row.locked ? GRAY : focus ? BOLD + MINT : STEEL;
			lines.push(
				border(
					label +
						paint(fit(value, inner - primary - scope - 1), tint) +
						(scope ? paint(` ${row.scope}`, GRAY) : ""),
				),
			);
		}
		if (space) lines.push(border(""));
		const valid = this.#valid(active);
		const hint = this.#hint();
		const help =
			!valid && active.range ? `Enter a number from ${active.range.min} to ${active.range.max}.` : active.hint;
		const keys = editing
			? inner >= 40
				? "←→ change   Enter save   Esc back"
				: "←→ edit  Enter save  Esc back"
			: inner >= 40
				? "↑↓ move   Enter select   Esc close"
				: "↑↓ move  Enter  Esc close";
		lines.push(
			border(paint(indent + help, valid ? STEEL : AMBER)),
			border(paint(hint ?? indent + keys, hint ? AMBER : GRAY)),
			paint(`╰${"─".repeat(inner)}╯`, REDSTONE),
		);
		return lines.map((line) => fit(line, width));
	}
}
