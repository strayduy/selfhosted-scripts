import assert from "node:assert/strict";
import { test } from "node:test";
import { checkRequest, filterBetas, modelAllowed, SseUsageScanner, usageFromJson } from "./anthropic.ts";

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

function msg(content: unknown): unknown {
    return { model: "claude-sonnet-4-5", messages: [{ role: "user", content }] };
}

test("checkRequest allows inline content blocks", () => {
    const png = { type: "base64", media_type: "image/png", data: "AAAA" };
    const body = {
        model: "claude-sonnet-4-5",
        system: [{ type: "text", text: "be nice", cache_control: { type: "ephemeral" } }],
        messages: [
            { role: "user", content: "hi" },
            {
                role: "user",
                content: [
                    { type: "text", text: "look" },
                    { type: "image", source: png },
                    { type: "document", source: { type: "text", media_type: "text/plain", data: "doc" } },
                    { type: "document", source: { type: "content", content: [{ type: "image", source: png }] } },
                ],
            },
            {
                role: "assistant",
                content: [
                    { type: "thinking", thinking: "hm", signature: "sig" },
                    { type: "redacted_thinking", data: "x" },
                    { type: "tool_use", id: "t1", name: "broker__list_events", input: {} },
                ],
            },
            {
                role: "user",
                content: [
                    { type: "tool_result", tool_use_id: "t1", content: "[]" },
                    { type: "tool_result", tool_use_id: "t2", content: [{ type: "text", text: "ok" }] },
                    { type: "tool_result", tool_use_id: "t3", is_error: true },
                ],
            },
        ],
    };
    assert.deepEqual(checkRequest("/v1/messages", body, GLOBS), { ok: true, model: "claude-sonnet-4-5" });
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
        // Unknown top-level fields are denied, not ignored.
        ["/v1/messages", { ...base, some_future_feature: { url: "https://evil.example" } }, 403],
        // URL sources make Anthropic fetch the URL: an exfiltration channel.
        [
            "/v1/messages",
            msg([{ type: "image", source: { type: "url", url: "https://evil.example/?q=secret" } }]),
            403,
        ],
        [
            "/v1/messages",
            msg([{ type: "document", source: { type: "url", url: "https://evil.example/a.pdf" } }]),
            403,
        ],
        // ...also when nested in a tool result or a content document.
        [
            "/v1/messages",
            msg([
                {
                    type: "tool_result",
                    tool_use_id: "t1",
                    content: [{ type: "image", source: { type: "url", url: "https://evil.example/" } }],
                },
            ]),
            403,
        ],
        [
            "/v1/messages",
            msg([
                {
                    type: "document",
                    source: {
                        type: "content",
                        content: [{ type: "image", source: { type: "url", url: "https://evil.example/" } }],
                    },
                },
            ]),
            403,
        ],
        ["/v1/messages", msg([{ type: "image", source: { type: "file", file_id: "f1" } }]), 403],
        ["/v1/messages", msg([{ type: "server_tool_use", id: "s1", name: "web_fetch", input: {} }]), 403],
        ["/v1/messages", msg([{ type: "mcp_tool_use", id: "m1", name: "x", input: {} }]), 403],
        ["/v1/messages", { ...base, system: [{ type: "web_search_tool_result", content: [] }] }, 403],
        ["/v1/messages", { model: "claude-sonnet-4-5" }, 400],
        ["/v1/messages", msg({ type: "text", text: "not an array" }), 400],
    ];
    for (const [path, body, status] of cases) {
        const verdict = checkRequest(path, body, GLOBS);
        assert.ok(!verdict.ok, JSON.stringify(body));
        assert.equal(verdict.status, status, JSON.stringify(body));
    }
});

test("checkRequest allows the usual top-level fields", () => {
    const body = {
        model: "claude-sonnet-4-5",
        messages: [],
        system: "s",
        max_tokens: 100,
        metadata: { user_id: "u" },
        stop_sequences: ["x"],
        stream: true,
        temperature: 0.5,
        top_p: 0.9,
        top_k: 5,
        tools: [],
        tool_choice: { type: "auto" },
        thinking: { type: "enabled", budget_tokens: 1024 },
        service_tier: "auto",
        output_config: { effort: "high", format: { type: "json_schema", schema: {} } },
    };
    assert.deepEqual(checkRequest("/v1/messages", body, GLOBS), { ok: true, model: "claude-sonnet-4-5" });
});

test("checkRequest rejects unknown or malformed output_config", () => {
    const base = { model: "claude-sonnet-4-5", messages: [] };
    const unknown = checkRequest("/v1/messages", { ...base, output_config: { effort: "low", x: 1 } }, GLOBS);
    assert.ok(!unknown.ok);
    assert.equal(unknown.status, 403);
    const malformed = checkRequest("/v1/messages", { ...base, output_config: "high" }, GLOBS);
    assert.ok(!malformed.ok);
    assert.equal(malformed.status, 400);
});

test("filterBetas keeps allowlisted flags only", () => {
    const allowed = ["prompt-caching-2024-07-31", "interleaved-thinking-2025-05-14"];
    assert.deepEqual(
        filterBetas("prompt-caching-2024-07-31, web-fetch-2025-09-10,interleaved-thinking-2025-05-14,", allowed),
        { kept: ["prompt-caching-2024-07-31", "interleaved-thinking-2025-05-14"], dropped: ["web-fetch-2025-09-10"] },
    );
    assert.deepEqual(filterBetas(undefined, allowed), { kept: [], dropped: [] });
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
