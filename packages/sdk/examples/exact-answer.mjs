// A trusted extension runs in your Node process. Keep it outside the agent's checkout.
export default {
	name: "math",
	checks: [{ name: "exact", command: "grep -qx 42 answer.txt", visibility: "holdout" }],
};
