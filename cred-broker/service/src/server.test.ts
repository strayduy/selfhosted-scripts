// End-to-end over real HTTP: the MCP SDK client against the broker.

import assert from "node:assert/strict";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CalendarService } from "./calendar.ts";
import { RateLimiter } from "./ratelimit.ts";
import { createCredBrokerServer } from "./server.ts";
import { FakeBackend, TEST_CONFIG } from "./testing/fakes.ts";

const MCP_TOKEN = "m".repeat(40);

let broker: Server;
let base = "";
const backend = new FakeBackend();

function listen(server: Server): Promise<string> {
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
        });
    });
}

before(async () => {
    broker = createCredBrokerServer({
        tools: {
            calendar: new CalendarService(TEST_CONFIG, backend),
            search: (query) => Promise.resolve([{ title: `about ${query}`, url: "https://example.com", snippet: "s" }]),
            searchMaxResults: 5,
            timezone: TEST_CONFIG.timezone,
            writeLimiter: new RateLimiter(2, 60_000),
            searchLimiter: new RateLimiter(10, 60_000),
        },
        mcpClientToken: MCP_TOKEN,
    });
    base = await listen(broker);
});

after(() => {
    broker.close();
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

test("healthz is open, MCP needs a token, and the old proxy is gone", async () => {
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
    const legacy = await fetch(`${base}/anthropic/v1/messages`, {
        method: "POST",
        headers: { authorization: `Bearer ${MCP_TOKEN}` },
        body: "{}",
    });
    assert.equal(legacy.status, 404);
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
