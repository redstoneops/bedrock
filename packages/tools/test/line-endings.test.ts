import { expect, it } from "vitest";
import { applySection, contentTag, parsePatch } from "../src/index.ts";

it("matches byte splices for each possible line ending in a five-row document", () => {
	const rows = ["one", "🌿", "e\u0301", "   ", "東京"];
	let cases = 0;
	for (let mask = 0; mask < 32; mask++) {
		const ends = rows.map((_, i) => (mask & (1 << i) ? "\r\n" : "\n"));
		const original = rows.map((text, i) => text + ends[i]);
		for (const prefix of ["", "\ufeff"]) {
			const input = prefix + original.join("");
			for (const i of rows.keys()) {
				const extra = `value${ends[i]}`;
				for (const [command, body, replacement] of [
					["PUT", "\nvalue", extra],
					["CUT", "", ""],
					["INS.PRE", "\nvalue", extra + original[i]],
					["INS.POST", "\nvalue", original[i] + extra],
				]) {
					const patch = parsePatch(`¶data.txt#${contentTag(input)}\n${command} ${i + 1}${body}`);
					if (!patch.ok) throw new Error(patch.error);
					const result = applySection(input, patch.sections[0]);
					if (!result.ok) throw new Error(result.error);
					const expected = prefix + original.with(i, replacement).join("");
					expect(
						Buffer.from(result.content).equals(Buffer.from(expected)),
						`mask ${mask}, ${command} ${i + 1}`,
					).toBe(true);
					cases++;
				}
			}
		}
	}
	expect(cases).toBe(1280);
});
