// Keyless search sources for web_search. Each source is a public, documented JSON/Atom API
// that answers automated clients; generic HTML search engines serve captchas to bots.

import type { WebRequest } from "./web-client.ts";

export interface SearchHit {
	title: string;
	url: string;
	snippet: string;
	source: string;
}

const AGENT = { "user-agent": "bedrock-harness/0.1 (coding agent research tool)" };

function decode(text: string): string {
	return text
		.replace(/<[^>]+>/g, "")
		.replace(/&quot;/g, '"')
		.replace(/&#39;|&#x27;/g, "'")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

async function json(send: WebRequest, url: string, signal?: AbortSignal): Promise<unknown> {
	const response = await send(new URL(url), { ...AGENT, accept: "application/json" }, signal);
	if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
	return JSON.parse(response.body);
}

type Source = (query: string, limit: number, send: WebRequest, signal?: AbortSignal) => Promise<SearchHit[]>;

const wikipedia: Source = async (query, limit, send, signal) => {
	const body = (await json(
		send,
		`https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=${limit}&srsearch=${encodeURIComponent(query)}`,
		signal,
	)) as { query?: { search?: Array<{ title: string; snippet: string }> } };
	return (body.query?.search ?? []).map((item) => ({
		title: decode(item.title),
		url: `https://en.wikipedia.org/wiki/${encodeURIComponent(item.title.replaceAll(" ", "_"))}`,
		snippet: decode(item.snippet),
		source: "wikipedia",
	}));
};

const arxiv: Source = async (query, limit, send, signal) => {
	const terms = query
		.split(/\s+/)
		.filter(Boolean)
		.map((term) => `all:${term}`)
		.join("+AND+");
	const response = await send(
		new URL(
			`https://export.arxiv.org/api/query?search_query=${encodeURIComponent(terms).replaceAll("%2B", "+")}&max_results=${limit}&sortBy=relevance`,
		),
		{ ...AGENT, accept: "application/atom+xml" },
		signal,
	);
	if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
	return response.body
		.split("<entry>")
		.slice(1)
		.map((entry) => ({
			title: decode(/<title>([\s\S]*?)<\/title>/.exec(entry)?.[1] ?? ""),
			url: (/<id>([\s\S]*?)<\/id>/.exec(entry)?.[1] ?? "").trim().replace(/^http:/, "https:"),
			snippet: `${decode(/<published>([\s\S]*?)<\/published>/.exec(entry)?.[1] ?? "").slice(0, 10)} ${decode(/<summary>([\s\S]*?)<\/summary>/.exec(entry)?.[1] ?? "").slice(0, 400)}`,
			source: "arxiv",
		}))
		.filter((hit) => hit.url.startsWith("https://"));
};

const github: Source = async (query, limit, send, signal) => {
	const body = (await json(
		send,
		`https://api.github.com/search/repositories?per_page=${limit}&q=${encodeURIComponent(query)}`,
		signal,
	)) as {
		items?: Array<{
			full_name: string;
			html_url: string;
			description?: string;
			stargazers_count?: number;
			pushed_at?: string;
		}>;
	};
	return (body.items ?? []).map((item) => ({
		title: item.full_name,
		url: item.html_url,
		snippet: `${item.stargazers_count ?? 0}★ · pushed ${item.pushed_at?.slice(0, 10) ?? "?"} · ${item.description ?? ""}`,
		source: "github",
	}));
};

const stackoverflow: Source = async (query, limit, send, signal) => {
	const body = (await json(
		send,
		`https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&site=stackoverflow&pagesize=${limit}&q=${encodeURIComponent(query)}`,
		signal,
	)) as { items?: Array<{ title: string; link: string; is_answered?: boolean; score?: number; tags?: string[] }> };
	return (body.items ?? []).map((item) => ({
		title: decode(item.title),
		url: item.link,
		snippet: `score ${item.score ?? 0}${item.is_answered ? " · answered" : ""} · ${(item.tags ?? []).join(", ")}`,
		source: "stackoverflow",
	}));
};

const npm: Source = async (query, limit, send, signal) => {
	const body = (await json(
		send,
		`https://registry.npmjs.org/-/v1/search?size=${limit}&text=${encodeURIComponent(query)}`,
		signal,
	)) as {
		objects?: Array<{ package: { name: string; version: string; description?: string; links?: { npm?: string } } }>;
	};
	return (body.objects ?? []).map(({ package: pkg }) => ({
		title: `${pkg.name}@${pkg.version}`,
		url: pkg.links?.npm ?? `https://www.npmjs.com/package/${pkg.name}`,
		snippet: pkg.description ?? "",
		source: "npm",
	}));
};

export const SEARCH_SOURCES: Record<string, Source> = { wikipedia, arxiv, github, stackoverflow, npm };

/** Queries the selected keyless sources in parallel; a failing source is reported, not fatal. */
export async function federatedSearch(
	query: string,
	sources: string[],
	limit: number,
	send: WebRequest,
	signal?: AbortSignal,
): Promise<{ hits: SearchHit[]; failed: string[] }> {
	const failed: string[] = [];
	const results = await Promise.all(
		sources.map(async (name) => {
			const source = SEARCH_SOURCES[name];
			if (!source) return [];
			try {
				return await source(query, limit, send, signal);
			} catch {
				failed.push(name);
				return [];
			}
		}),
	);
	// Interleave so the first page shows every source, not only the first one's results.
	const hits: SearchHit[] = [];
	for (let index = 0; index < limit; index++) for (const list of results) if (list[index]) hits.push(list[index]);
	return { hits, failed };
}
