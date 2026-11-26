// End-to-end over real HTTP: the MCP SDK client against the broker, and the
// Anthropic pass-through against a fake upstream.

import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CalendarService } from "./calendar.ts";
import { RateLimiter } from "./ratelimit.ts";
import { createCredBrokerServer } from "./server.ts";
import { FakeBackend, TEST_CONFIG } from "./testing/fakes.ts";

const MCP_TOKEN = "m".repeat(40);
const ANTHROPIC_TOKEN = "a".repeat(40);
const REAL_KEY = "sk-ant-real-key";

let broker: Server;
let upstream: Server;
let base = "";
const backend = new FakeBackend();
const upstreamSeen: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];

function listen(server: Server): Promise<string> {
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        });
    });
}

before(async () => {
    upstream = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            upstreamSeen.push({ path: req.url ?? "", headers: req.headers, body });
            if ((JSON.parse(body) as { stream?: boolean }).stream === true) {
                res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_1", "x-internal": "drop" });
                res.write('data: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n');
                res.end('data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n');
            } else {
                res.writeHead(200, { "content-type": "application/json" });
                res.end('{"type":"message","usage":{"input_tokens":1,"output_tokens":2}}');
            }
        });
    });
    const upstreamUrl = await listen(upstream);

    broker = createCredBrokerServer({
        tools: {
            calendar: new CalendarService(TEST_CONFIG, backend),
            search: (query) => Promise.resolve([{ title: `about ${query}`, url: "https://example.com", snippet: "s" }]),
            searchMaxResults: 5,
            timezone: TEST_CONFIG.timezone,
            writeLimiter: new RateLimiter(2, 60_000),
            searchLimiter: new RateLimiter(10, 60_000),
        },
        anthropic: {
            upstream: upstreamUrl,
            apiKey: REAL_KEY,
            allowedModels: ["claude-sonnet-*"],
            allowedBetas: ["prompt-caching-2024-07-31"],
            maxRequestBytes: 1024 * 1024,
        },
        anthropicClientToken: ANTHROPIC_TOKEN,
        mcpClientToken: MCP_TOKEN,
    });
    base = await listen(broker);
});

after(() => {
    broker.close();
    upstream.close();
});

async function mcpClient(token: string): Promise<Client> {
    const client = new Client({ name: "test", version: "0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
    });
    await client.connect(transport);
    return client;
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
    const content = result.content as { type: string; text?: string }[];
    return content.map((c) => c.text ?? "").join("");
}

test("healthz is open, everything else needs a token", async () => {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(`${base}/anthropic/v1/messages`, { method: "POST", body: "{}" })).status, 401);
    assert.equal((await fetch(`${base}/other`)).status, 404);
    await assert.rejects(mcpClient("wrong-token".repeat(4)));
});

test("MCP exposes exactly the narrow tool set", async () => {
    const client = await mcpClient(MCP_TOKEN);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), [
        "create_event",
        "delete_event",
        "list_calendars",
        "list_events",
        "update_event",
        "web_search",
    ]);
    const create = tools.find((t) => t.name === "create_event");
    const props = (create?.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
    assert.deepEqual(props["calendar"]?.enum, ["family"]);
    assert.equal(props["attendees"], undefined);
    await client.close();
});

test("MCP tools call through, validate input and rate-limit writes", async () => {
    const client = await mcpClient(MCP_TOKEN);

    const created = await client.callTool({
        name: "create_event",
        arguments: { calendar: "family", title: "Pizza night", start: "2026-12-04T18:00", end: "2026-12-04T20:00" },
    });
    assert.notEqual(created.isError, true, text(created));
    assert.match(text(created), /Pizza night/);

    // Read-only calendar is not even a valid enum value for writes.
    const denied = await client.callTool({
        name: "create_event",
        arguments: { calendar: "alex", title: "x", start: "2026-12-04" },
    });
    assert.equal(denied.isError, true);

    const bad = await client.callTool({
        name: "create_event",
        arguments: { calendar: "family", title: "x", start: "next tuesday" },
    });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /invalid time/);

    // Limit is 2 writes. The bad-time call failed, so it gave its slot back:
    // this delete takes the second slot and the next write is refused.
    const deleted = await client.callTool({ name: "delete_event", arguments: { calendar: "family", eventId: "evt1" } });
    assert.notEqual(deleted.isError, true, text(deleted));
    const limited = await client.callTool({ name: "delete_event", arguments: { calendar: "family", eventId: "evt1" } });
    assert.equal(limited.isError, true);
    assert.match(text(limited), /limit/);

    const search = await client.callTool({ name: "web_search", arguments: { query: "lentil soup" } });
    assert.match(text(search), /about lentil soup/);
    await client.close();
});

test("Anthropic proxy swaps the key, filters headers and streams", async () => {
    const res = await fetch(`${base}/anthropic/v1/messages`, {
        method: "POST",
        headers: {
            "x-api-key": ANTHROPIC_TOKEN,
            "anthropic-version": "2023-06-01",
            "content-type": "application/json",
            cookie: "should-not-forward",
            "anthropic-beta": "prompt-caching-2024-07-31,web-fetch-2025-09-10",
        },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [] }),
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("request-id"), "req_1");
    assert.equal(res.headers.get("x-internal"), null);
    assert.match(await res.text(), /message_delta/);

    const seen = upstreamSeen.at(-1);
    assert.equal(seen?.path, "/v1/messages");
    assert.equal(seen.headers["x-api-key"], REAL_KEY);
    assert.equal(seen.headers.cookie, undefined);
    assert.equal(seen.headers.authorization, undefined);
    assert.equal(seen.headers["anthropic-beta"], "prompt-caching-2024-07-31");
});

test("Anthropic proxy forwards the checked body, not the raw bytes", async () => {
    // Duplicate keys: JSON.parse keeps the last one. An upstream parser that
    // kept the first would see the server-side tool if we forwarded raw bytes.
    const raw =
        '{"model":"claude-sonnet-4-5","messages":[],' +
        '"tools":[{"type":"web_fetch_20250910","name":"web_fetch"}],"tools":[]}';
    const res = await fetch(`${base}/anthropic/v1/messages`, {
        method: "POST",
        headers: { "x-api-key": ANTHROPIC_TOKEN, "content-type": "application/json" },
        body: raw,
    });
    assert.equal(res.status, 200);
    await res.text();
    const seen = upstreamSeen.at(-1);
    assert.equal(seen?.body, '{"model":"claude-sonnet-4-5","messages":[],"tools":[]}');
    assert.equal(seen.headers["anthropic-beta"], undefined);
});

test("Anthropic proxy enforces policy before contacting upstream", async () => {
    const before = upstreamSeen.length;
    const res = await fetch(`${base}/anthropic/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${ANTHROPIC_TOKEN}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-opus-4", messages: [] }),
    });
    assert.equal(res.status, 403);
    assert.match(await res.text(), /permission_error/);
    const files = await fetch(`${base}/anthropic/v1/files`, {
        method: "POST",
        headers: { "x-api-key": ANTHROPIC_TOKEN },
        body: "{}",
    });
    assert.equal(files.status, 404);
    assert.equal(upstreamSeen.length, before);
});
