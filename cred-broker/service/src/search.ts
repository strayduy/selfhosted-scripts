// Web search through Tavily. The API key stays on the broker; the agent only
// sees titles, URLs and snippets. There is deliberately no "fetch this URL"
// tool: arbitrary fetches are the easiest way to exfiltrate data.

export const MAX_QUERY_CHARS = 400;
const MAX_SNIPPET_CHARS = 1000;

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
}

export type SearchFn = (query: string, maxResults: number) => Promise<SearchResult[]>;

interface TavilyResponse {
    results?: { title?: unknown; url?: unknown; content?: unknown }[];
}

export function tavilySearch(apiKey: string, upstream: string, fetchImpl: typeof fetch = fetch): SearchFn {
    return async (query, maxResults) => {
        const res = await fetchImpl(new URL("/search", upstream), {
            method: "POST",
            headers: {
                "content-type": "application/json",
                authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify({
                query,
                max_results: maxResults,
                search_depth: "basic",
                include_answer: false,
                include_raw_content: false,
                include_images: false,
            }),
            signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) throw new Error(`search provider returned HTTP ${res.status}`);
        const data = (await res.json()) as TavilyResponse;
        return (data.results ?? []).slice(0, maxResults).map((r) => {
            const snippet = typeof r.content === "string" ? r.content : "";
            return {
                title: typeof r.title === "string" ? r.title : "",
                url: typeof r.url === "string" ? r.url : "",
                snippet: snippet.length > MAX_SNIPPET_CHARS ? `${snippet.slice(0, MAX_SNIPPET_CHARS)}…` : snippet,
            };
        });
    };
}
