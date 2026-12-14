import { expect, it } from "vitest";
import { validateLimits } from "../src/limits.ts";

it.each(["turns", "parallel", "max-attempts", "attempts"])("validates --%s as a count before launch", (key) => {
	for (const value of ["", "0", "-1", "0.5", "12x", "Infinity", "9007199254740992"])
		expect(() => validateLimits({ [key]: value })).toThrow(`--${key} expects a positive integer`);
	expect(() => validateLimits({ [key]: "2" })).not.toThrow();
});

it("allows fractional hours and explicit zero cost without accepting unusable durations or blank amounts", () => {
	for (const value of ["1e-12", "0", "-2", "", "1e50", "Infinity", "x"])
		expect(() => validateLimits({ hours: value })).toThrow("--hours");
	for (const value of [" ", "-1", "NaN", "Infinity"])
		expect(() => validateLimits({ "max-usd": value })).toThrow("--max-usd");
	expect(() => validateLimits({ hours: "0.25", "max-usd": "0" })).not.toThrow();
	expect(() => validateLimits({ "max-usd": "0.30" })).not.toThrow();
	expect(() => validateLimits({})).not.toThrow();
});
