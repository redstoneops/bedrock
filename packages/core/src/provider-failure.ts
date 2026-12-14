// Provider responses can contain private request or account data. Only these
// fixed explanations belong in durable summaries. Do not echo a response body.
export function providerFailureSummary(message: string): string {
	if (/\b(?:401|403)\b|invalid_api_key|unauthori[sz]ed|authentication fail/i.test(message))
		return "The model provider rejected access. Check the selected account with /login.";
	if (/\b402\b|insufficient[_ -]?(?:quota|balance)|billing|payment_required/i.test(message))
		return "The provider reported a billing or quota problem. Check the account before trying again.";
	if (/\b429\b|rate.?limit/i.test(message))
		return "The model provider is rate limiting requests. Wait before retrying.";
	if (/\b(?:ENOTFOUND|EAI_AGAIN)\b/i.test(message))
		return "Could not resolve the model provider address. Check the connection and endpoint, then retry.";
	if (/\b(?:ENETDOWN|ENETUNREACH|EHOSTUNREACH|ECONNREFUSED)\b/i.test(message))
		return "Could not reach the model provider. Check the connection and endpoint, then retry.";
	if (/\b(?:ETIMEDOUT|UND_ERR_(?:CONNECT|HEADERS|BODY)_TIMEOUT)\b|timed? ?out/i.test(message))
		return "The model request timed out. Check the connection and review any changes before retrying.";
	if (/\b(?:ECONNRESET|EPIPE|UND_ERR_SOCKET)\b|socket hang up|fetch failed/i.test(message))
		return "The connection to the model provider failed. Review any changes before retrying.";
	if (/\b(?:500|502|503|504|529)\b|overloaded/i.test(message))
		return "The model provider reported a server error. Retry later or select another model with /model.";
	if (/model_not_found|unknown model|model .*not supported/i.test(message))
		return "The requested model is unavailable. Check the selection with /model.";
	return "A model request failed before the worker could finish.";
}
