// The welcome screen is rendered into the space left by the real editor.
// Keep its useful actions and permission warning independent of the artwork.
import { visibleWidth } from "@earendil-works/pi-tui";
import { fit, wrap } from "./columns.ts";
import { BOLD, DIM, GRAY, GREEN, paint, RED, REDSTONE, YELLOW } from "./style.ts";
import type { MissionView } from "./view.ts";

const letters = [
	"█████▄ ██████ █████▄ █████▄ ▄████▄ ▄█████ ██  ▄█",
	"██  ██ ██     ██  ██ ██  ██ ██  ██ ██     ██▄██ ",
	"█████▄ █████  ██  ██ █████  ██  ██ ██     ████  ",
	"██  ██ ██     ██  ██ ██ ▀█▄ ██  ██ ██     ██ ▀█▄",
	"█████▀ ██████ █████▀ ██  ██ ▀████▀ ▀█████ ██  ██",
];
// Two facets of ore with a lit seam. Only single-cell block characters.
const ore = [
	paint("   ▄████▄   ", REDSTONE),
	paint("▄██", REDSTONE) + paint("▀▀▄▄▀▀", YELLOW) + paint("██▄", REDSTONE),
	paint("██▄▀██", REDSTONE) + paint("██▀▄██", RED),
	paint("██▀▄██", RED) + paint("██▄▀██", REDSTONE),
	paint("  ▀▀██", RED) + paint("██▀▀  ", REDSTONE),
];
const tagline = "agents that stand on verified ground";
export const WELCOME_FRAMES = 15;
export const WELCOME_INTERVAL = 60;

/** One traveling glint. The wordmark stays readable and never changes width. */
function oreLight(line: string, row: number, frame?: number) {
	if (frame === undefined) return paint(line, BOLD);
	const edge = frame * 4 - row;
	const part = (from: number, to: number, style: string) => {
		const cells = line.slice(Math.max(0, from), Math.max(0, to));
		return cells ? paint(cells, BOLD + style) : "";
	};
	return (
		part(0, edge - 6, "") +
		part(edge - 6, edge - 2, REDSTONE) +
		part(edge - 2, edge, YELLOW) +
		part(edge, edge + 2, REDSTONE) +
		part(edge + 2, line.length, "")
	);
}

function banner(width: number, height: number, frame?: number) {
	if (width >= 48 && height >= 7) {
		const center = (text: string) => " ".repeat(Math.max(0, Math.floor((width - visibleWidth(text)) / 2))) + text;
		return [
			...letters.map((line, i) => center(`${width >= 62 ? `${ore[i]}  ` : ""}${oreLight(line, i, frame)}`)),
			center(paint("─◆─  ", REDSTONE) + paint(tagline, DIM) + paint("  ─◆─", REDSTONE)),
			"",
		];
	}
	if (width >= 39 && height >= 3) {
		return [
			paint("  ▄█▄  ", REDSTONE) + paint(" B E D R O C K", BOLD),
			paint("  ▀█▀  ", RED) + paint(" coding agent", DIM),
			"",
		];
	}
	return [];
}

/** Prioritize the access warning and commands when opening completions or resizing. */
export function renderWelcome(view: MissionView, width: number, height = 24): string[] {
	const span = Math.max(1, Math.min(84, width - (width >= 72 ? 8 : 4)));
	const indent = " ".repeat(Math.max(0, Math.floor((width - span) / 2)));
	const chat = view.layout === "chat";
	const label = (name: string) => paint(name, BOLD + REDSTONE);
	const selected = view.model || "automatic";
	const model = selected.startsWith("auto (") && span < 8 + visibleWidth(selected) ? selected.slice(6, -1) : selected;
	const access = view.access || "not reported";
	const warning = view.accessWarning;
	const warnings = warning
		? wrap(warning, Math.max(1, span - 3)).map((line, i) => paint(i ? "│  " : "!  ", YELLOW) + line)
		: [];
	const room = Math.max(1, height - warnings.length);
	const actions = [
		["/login", "Sign in"],
		["/model", "Choose a model"],
		["/providers", "Cloud or local"],
		chat ? ["/resume", "Reopen a session"] : ["/plan", "Preview a task"],
	];
	const action = (pair: string[]) => label(pair[0].padEnd(12)) + pair[1];
	const field = (key: string, value: string) => paint(key.padEnd(8), DIM) + value;
	const scoped = Boolean(view.model && !selected.startsWith("auto ("));
	const info = [
		field("Model", model + (scoped ? paint(" (all roles)", DIM) : "")),
		field("Access", paint(access, warning || access.includes("allow-all") ? YELLOW : GREEN)),
		field("Web", view.web ?? "off"),
		...(view.sessionLabel ? [field("Session", view.sessionLabel)] : []),
	];
	const rows: string[] = [];
	const shortcuts = actions.map(([name]) => label(name)).join("  ");
	if (span >= 69 && room >= 5) {
		const left = Math.max(29, Math.min(35, span - 3 - Math.max(...info.map((line) => visibleWidth(line)))));
		const pair = (a: string, b: string) => fit(a, left) + paint("│  ", GRAY) + b;
		rows.push(pair(paint("GET STARTED", BOLD), paint("SESSION", BOLD)));
		for (const [i, entry] of actions.entries()) rows.push(pair(action(entry), info[i] ?? ""));
	} else if (span >= 34 && room >= 6) {
		rows.push(shortcuts, "", ...info);
	} else {
		rows.push(shortcuts, info[1], info[0], ...info.slice(2));
	}
	const space = room - rows.length;
	const brand = banner(span, space, view.welcomeFrame);
	rows.unshift(...brand);
	const spare = room - rows.length;
	if (spare >= 3 && span >= 44) {
		rows.push(
			"",
			paint("Try  ", DIM) +
				paint("›  ", REDSTONE) +
				(chat ? "Explain the last change" : "Find the failing test and fix it"),
		);
	}
	if (warnings.length && rows.length < room) rows.push("");
	return [...rows.slice(0, room), ...warnings].slice(0, height).map((line) => indent + fit(line, span));
}
