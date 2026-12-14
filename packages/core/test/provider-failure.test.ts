import { expect, it } from "vitest";
import { providerFailureSummary } from "../src/provider-failure.ts";

it.each([
	["getaddrinfo ENOTFOUND", "resolve"],
	["EAI_AGAIN", "resolve"],
	["terminated: read EHOSTUNREACH", "reach"],
	["timeout", "timed out"],
	["ECONNRESET", "connection"],
	["401 unauthorized", "/login"],
	["402 insufficient balance", "billing"],
	["429 too many requests", "rate limiting"],
	["503", "server error"],
	["model_not_found", "/model"],
	["ambiguous response", "model request failed"],
])("classifies %s without repeating raw payloads", (code, category) => {
	const reason = providerFailureSummary(`${code} provider-private-data`);
	expect(reason).toContain(category);
	expect(reason).not.toContain("provider-private-data");
});
