// Shared ANSI styles for the transcript, activity row and tool details.
export const RESET = "\u001b[0m";
export const DIM = "\u001b[2m";
export const BOLD = "\u001b[1m";
export const ITALIC = "\u001b[3m";
export const UNDERLINE = "\u001b[4m";
export const STRIKE = "\u001b[9m";
export const RED = "\u001b[31m";
export const GREEN = "\u001b[32m";
export const YELLOW = "\u001b[33m";
export const BLUE = "\u001b[34m";
export const MAGENTA = "\u001b[35m";
export const CYAN = "\u001b[36m";
export function ansiColor(index: number): string {
	return `\u001b[38;5;${index}m`;
}
export const REDSTONE = ansiColor(203);
export const AMBER = ansiColor(215);
export const STEEL = ansiColor(110);
export const MINT = ansiColor(115);
export const GRAY = "\u001b[90m";

// NO_COLOR disables color, but keeps non-color cues such as bold and underlines.
// Match only our styles, never message text or pi-tui's cursor controls.
const monochrome = Boolean(process.env.NO_COLOR);
const colorCodes = /\u001b\[(?:[349][0-7]|10[0-7]|[34]8;(?:5;\d+|2;\d+;\d+;\d+))m/g;

export function paint(text: string, style: string): string {
	const format = monochrome ? style.replace(colorCodes, "") : style;
	return format ? `${format}${text}${RESET}` : text;
}
