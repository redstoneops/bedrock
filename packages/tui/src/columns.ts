import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Pads or clips to exactly `width` visible columns. */
export function fit(text: string, width: number): string {
	const clipped = truncateToWidth(text, Math.max(0, width), "…");
	const pad = Math.max(0, width - visibleWidth(clipped));
	return `${clipped}${" ".repeat(pad)}`;
}

/** Wraps text to `width` columns, preserving explicit newlines. */
export function wrap(text: string, width: number): string[] {
	return wrapTextWithAnsi(text, Math.max(4, width));
}
