import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequest, modelAllowed, SseUsageScanner, usageFromJson } from "./anthropic.ts";

const GLOBS = ["claude-sonnet-*", "claude-haiku-*"];

test("modelAllowed matches globs exactly", () => {
    assert.ok(modelAllowed("claude-sonnet-4-5", GLOBS));
    assert.ok(modelAllowed("claude-haiku-4-5-20251001", GLOBS));
    assert.ok(!modelAllowed("claude-opus-4-1", GLOBS));
    assert.ok(!modelAllowed("xclaude-sonnet-4", GLOBS));
});

test("checkRequest allows plain messages with client tools", () => {
    const verdict = checkRequest(
        "/v1/messages",
        {
            model: "claude-sonnet-4-5",
            messages: [],
            tools: [{ name: "broker__list_events", input_schema: {} }, { type: "custom", name: "x", input_schema: {} }],
        },
        GLOBS,
    );
    assert.deepEqual(verdict, { ok: true, model: "claude-sonnet-4-5" });
});

test("checkRequest denies other endpoints, models and server-side tools", () => {
    const base = { model: "claude-sonnet-4-5", messages: [] };
    const cases: [string, unknown, number][] = [
        ["/v1/files", base, 404],
        ["/v1/messages/batches", base, 404],
        ["/v1/messages", { ...base, model: "claude-opus-4" }, 403],
        ["/v1/messages", { messages: [] }, 400],
        ["/v1/messages", [], 400],
        ["/v1/messages", { ...base, tools: [{ type: "web_fetch_20250910", name: "web_fetch" }] }, 403],
        ["/v1/messages", { ...base, tools: [{ type: "web_search_20250305", name: "web_search" }] }, 403],
        ["/v1/messages", { ...base, tools: [{ type: "code_execution_20250825", name: "code" }] }, 403],
        ["/v1/messages", { ...base, mcp_servers: [{ type: "url", url: "https://evil.example" }] }, 403],
        ["/v1/messages", { ...base, container: "c1" }, 403],
    ];
    for (const [path, body, status] of cases) {
        const verdict = checkRequest(path, body, GLOBS);
        assert.ok(!verdict.ok, JSON.stringify(body));
        assert.equal(verdict.status, status, JSON.stringify(body));
    }
});

test("SseUsageScanner collects usage across chunk boundaries", () => {
    const stream =
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":3,"output_tokens":1}}}\n\n' +
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n' +
        'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n';
    const bytes = new TextEncoder().encode(stream);
    const scanner = new SseUsageScanner();
    for (let i = 0; i < bytes.length; i += 7) scanner.push(bytes.slice(i, i + 7));
    assert.deepEqual(scanner.usage, { input_tokens: 12, cache_read_input_tokens: 3, output_tokens: 42 });
});

test("usageFromJson tolerates non-JSON", () => {
    assert.deepEqual(usageFromJson('{"usage":{"input_tokens":5,"output_tokens":7}}'), {
        input_tokens: 5,
        output_tokens: 7,
    });
    assert.deepEqual(usageFromJson("<html>"), {});
});
