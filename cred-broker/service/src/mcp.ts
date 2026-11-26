// The MCP tool surface the OpenClaw agent sees. Keep it small: every tool
// here is something a prompt-injected agent could also call.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { CalendarService } from "./calendar.ts";
import { log } from "./log.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { MAX_QUERY_CHARS, type SearchFn } from "./search.ts";

export interface ToolDeps {
    calendar: CalendarService;
    search: SearchFn;
    searchMaxResults: number;
    timezone: string;
    writeLimiter: RateLimiter;
    searchLimiter: RateLimiter;
}

const TIME_HELP =
    "Use YYYY-MM-DD for all-day events, or YYYY-MM-DDTHH:MM (local time) for timed events. " +
    "Local times are interpreted in the household time zone unless an offset like -08:00 is given.";

const title = z.string().trim().min(1).max(200);
const location = z.string().max(500);
const description = z.string().max(4000);
// Recurrence rules only (RFC 5545 lines Google accepts). No free-form fields.
const recurrence = z
    .array(z.string().regex(/^(RRULE|EXRULE|RDATE|EXDATE)[:;][A-Za-z0-9=;:,+\-/TZ]+$/, "invalid recurrence rule"))
    .max(5);
const eventId = z.string().regex(/^[a-zA-Z0-9_-]{1,1024}$/, "invalid event id");

function ok(value: unknown): CallToolResult {
    return { content: [{ type: "text", text: JSON.stringify(value, null, 1) }] };
}

function fail(message: string): CallToolResult {
    return { isError: true, content: [{ type: "text", text: message }] };
}

function errorMessage(err: unknown): string {
    // googleapis errors carry an HTTP status; surface it without the stack.
    if (typeof err === "object" && err !== null) {
        const status = (err as { status?: unknown }).status;
        const message = (err as { message?: unknown }).message;
        if (typeof status === "number") {
            if (status === 404) return "not found (wrong event id, or the calendar isn't shared with the broker)";
            if (status === 403) return "permission denied by Google (check calendar sharing)";
            return `Google Calendar error (HTTP ${status})`;
        }
        if (typeof message === "string") return message;
    }
    return String(err);
}

async function run(
    tool: string,
    fields: Record<string, string | undefined>,
    fn: () => Promise<unknown>,
    onError?: () => void,
) {
    try {
        const result = await fn();
        log("tool.call", { tool, ok: true, ...fields });
        return ok(result);
    } catch (err) {
        onError?.();
        const message = errorMessage(err);
        log("tool.call", { tool, ok: false, error: message, ...fields });
        return fail(message);
    }
}

export function buildMcpServer(deps: ToolDeps): McpServer {
    const server = new McpServer({ name: "cred-broker", version: "0.1.0" });
    const all = deps.calendar.calendars();
    const labels = all.map((c) => c.label);
    const writable = all.filter((c) => c.access === "write").map((c) => c.label);
    const [firstLabel, ...restLabels] = labels;
    if (firstLabel === undefined) throw new Error("no calendars configured");
    const anyCalendar = z.enum([firstLabel, ...restLabels]);

    server.registerTool(
        "list_calendars",
        {
            title: "List calendars",
            description:
                "List the household calendars you can see, with their labels and whether you may change them. " +
                `The household time zone is ${deps.timezone}.`,
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        () =>
            run("list_calendars", {}, () =>
                Promise.resolve({
                    timezone: deps.timezone,
                    calendars: all.map((c) => ({
                        label: c.label,
                        access: c.access,
                        ...(c.description !== undefined ? { description: c.description } : {}),
                    })),
                }),
            ),
    );

    server.registerTool(
        "list_events",
        {
            title: "List events",
            description:
                "List events between `from` and `to` (max 100 days), across all calendars or the ones given. " +
                "Recurring events are expanded into individual occurrences. " +
                "If `truncated` is true there were more events than `maxResults`; narrow the range. " +
                TIME_HELP,
            inputSchema: {
                from: z.string().describe("Start of the range (inclusive)."),
                to: z.string().describe("End of the range (exclusive)."),
                calendars: z.array(anyCalendar).min(1).optional().describe("Calendar labels; default: all."),
                query: z.string().max(200).optional().describe("Optional free-text filter."),
                maxResults: z.number().int().min(1).max(250).default(100),
            },
            annotations: { readOnlyHint: true, openWorldHint: false },
        },
        (args) =>
            run("list_events", { from: args.from, to: args.to }, () =>
                deps.calendar.listEvents({
                    from: args.from,
                    to: args.to,
                    calendars: args.calendars,
                    query: args.query,
                    maxResults: args.maxResults,
                }),
            ),
    );

    const [firstWritable, ...restWritable] = writable;
    if (firstWritable !== undefined) {
        const writableCalendar = z.enum([firstWritable, ...restWritable]);
        const guardWrite = (tool: string): CallToolResult | null => {
            if (deps.writeLimiter.tryTake()) return null;
            log("tool.rate_limited", { tool });
            return fail("calendar write limit reached for this hour; try again later");
        };
        // A failed write (bad input, unknown event, event with guests, Google
        // error) changed nothing, so it gives its slot back. The cap is on
        // damage, not on attempts. Rare edge: a timeout after Google already
        // committed the write is refunded too.
        const refundWrite = (): void => {
            deps.writeLimiter.refund();
        };

        server.registerTool(
            "create_event",
            {
                title: "Create event",
                description:
                    "Create an event on a writable calendar. Events cannot have guests or invitations. " +
                    "For all-day events `end` may be omitted (one day); otherwise `end` is exclusive. " +
                    TIME_HELP,
                inputSchema: {
                    calendar: writableCalendar,
                    title,
                    start: z.string(),
                    end: z.string().optional(),
                    location: location.optional(),
                    description: description.optional(),
                    recurrence: recurrence.optional().describe('RFC 5545 rules, e.g. ["RRULE:FREQ=WEEKLY;COUNT=4"].'),
                },
                annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            },
            async (args) =>
                guardWrite("create_event") ??
                (await run("create_event", { calendar: args.calendar, title: args.title }, () =>
                    deps.calendar.createEvent(args.calendar, args),
                    refundWrite,
                )),
        );

        server.registerTool(
            "update_event",
            {
                title: "Update event",
                description:
                    "Change fields of an existing event on a writable calendar. Only the fields you pass change. " +
                    "To change the time, pass `start` (and `end` for timed events). " +
                    TIME_HELP,
                inputSchema: {
                    calendar: writableCalendar,
                    eventId,
                    title: title.optional(),
                    start: z.string().optional(),
                    end: z.string().optional(),
                    location: location.optional(),
                    description: description.optional(),
                    recurrence: recurrence.optional(),
                },
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
            },
            async (args) =>
                guardWrite("update_event") ??
                (await run("update_event", { calendar: args.calendar, eventId: args.eventId }, () =>
                    deps.calendar.updateEvent(args.calendar, args.eventId, args),
                    refundWrite,
                )),
        );

        server.registerTool(
            "delete_event",
            {
                title: "Delete event",
                description:
                    "Delete an event from a writable calendar. Confirm with the person first. " +
                    "For a recurring event, passing an occurrence id deletes just that occurrence.",
                inputSchema: { calendar: writableCalendar, eventId },
                annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
            },
            async (args) =>
                guardWrite("delete_event") ??
                (await run("delete_event", { calendar: args.calendar, eventId: args.eventId }, async () => {
                    await deps.calendar.deleteEvent(args.calendar, args.eventId);
                    return { deleted: true };
                }, refundWrite)),
        );
    }

    server.registerTool(
        "web_search",
        {
            title: "Web search",
            description:
                "Search the web (e.g. for recipes or opening hours). Returns titles, URLs and short snippets. " +
                "Never include private details (names, addresses, schedules) in the query.",
            inputSchema: {
                query: z.string().trim().min(1).max(MAX_QUERY_CHARS),
                maxResults: z.number().int().min(1).max(deps.searchMaxResults).optional(),
            },
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        async (args) => {
            if (!deps.searchLimiter.tryTake()) {
                log("tool.rate_limited", { tool: "web_search" });
                return fail("search limit reached for this hour; try again later");
            }
            return run("web_search", {}, () => deps.search(args.query, args.maxResults ?? deps.searchMaxResults));
        },
    );

    return server;
}
