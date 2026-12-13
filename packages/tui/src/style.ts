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
export const REDSTONE = "\u001b[38;5;203m";
export const GRAY = "\u001b[90m";

/** Wraps text in an SGR color and resets it. */
export function paint(text: string, color: string): string {
	return `${color}${text}${RESET}`;
}
