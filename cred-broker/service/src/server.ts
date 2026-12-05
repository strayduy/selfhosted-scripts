// HTTP routing for the broker. One port, two routes:
//
//   GET  /healthz          unauthenticated liveness probe (no details)
//   POST /mcp              MCP streamable HTTP, bearer = MCP client token
//
// Network reachability is gated by the Tailscale ACL (or a loopback bind);
// the MCP token is also required for tool calls.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { bearerToken, tokenMatches } from "./auth.ts";
import { log } from "./log.ts";
import { buildMcpServer, type ToolDeps } from "./mcp.ts";

const MAX_MCP_BODY_BYTES = 1024 * 1024;

export interface CredBrokerDeps {
    tools: ToolDeps;
    mcpClientToken: string;
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer | null> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxBytes) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

async function handleMcp(req: IncomingMessage, res: ServerResponse, deps: CredBrokerDeps): Promise<void> {
    if (!tokenMatches(bearerToken(req.headers), deps.mcpClientToken)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
    }
    // Stateless mode (no sessionIdGenerator): one server + transport per
    // request, no sessions, so
    // there's no standalone GET stream or DELETE.
    if (req.method !== "POST") {
        res.writeHead(405, { allow: "POST" }).end();
        return;
    }
    const raw = await readBody(req, MAX_MCP_BODY_BYTES);
    if (raw === null) {
        sendJson(res, 413, { error: "request too large" });
        return;
    }
    let body: unknown;
    try {
        body = JSON.parse(raw.toString("utf8"));
    } catch {
        sendJson(res, 400, { error: "invalid JSON" });
        return;
    }

    const server = buildMcpServer(deps.tools);
    const transport = new StreamableHTTPServerTransport({});
    res.on("close", () => {
        void transport.close();
        void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
}

export async function route(req: IncomingMessage, res: ServerResponse, deps: CredBrokerDeps): Promise<void> {
    const url = new URL(req.url ?? "/", "http://broker.invalid");
    const path = url.pathname;

    if (path === "/healthz") {
        if (req.method !== "GET" && req.method !== "HEAD") {
            res.writeHead(405).end();
            return;
        }
        res.writeHead(200, { "content-type": "text/plain" }).end("ok\n");
        return;
    }
    if (path === "/mcp") {
        await handleMcp(req, res, deps);
        return;
    }
    sendJson(res, 404, { error: "not found" });
}

export function createCredBrokerServer(deps: CredBrokerDeps): Server {
    return createServer((req, res) => {
        const started = Date.now();
        res.on("finish", () => {
            log("http", {
                method: req.method,
                path: (req.url ?? "").split("?")[0],
                status: res.statusCode,
                ms: Date.now() - started,
            });
        });
        route(req, res, deps).catch((err: unknown) => {
            log("http.error", { path: req.url, error: String(err) });
            if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
            else res.destroy();
        });
    });
}
