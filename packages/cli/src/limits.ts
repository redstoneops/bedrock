// The CLI and RPC both admit work. Reject unusable limits before starting a runtime.
export function positiveCount(name: string, value: number): number {
	if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} expects a positive integer`);
	return value;
}

export function validateLimits(values: Record<string, unknown>): void {
	for (const name of ["max-attempts", "attempts", "parallel", "turns"]) {
		const raw = values[name];
		if (raw !== undefined) positiveCount(`--${name}`, Number(raw));
	}
	const hours = values.hours;
	if (hours !== undefined) {
		const ms = Math.round(Number(hours) * 3_600_000);
		if (!Number.isSafeInteger(ms) || ms < 1) throw new Error("--hours expects a positive duration in hours");
	}
	const usd = values["max-usd"];
	if (usd !== undefined && (!String(usd).trim() || !Number.isFinite(Number(usd)) || Number(usd) < 0))
		throw new Error("--max-usd expects a non-negative amount");
}
