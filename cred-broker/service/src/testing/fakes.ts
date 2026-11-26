// Test doubles shared by the test files. Not part of the build.

import type { calendar_v3 } from "@googleapis/calendar";
import type { CalendarBackend } from "../calendar.ts";
import type { Config } from "../config.ts";
import { parseConfig } from "../config.ts";

export const TEST_CONFIG: Config = parseConfig({
    timezone: "America/Los_Angeles",
    calendars: [
        { label: "family", id: "family@group.calendar.google.com", access: "write" },
        { label: "alex", id: "alex@example.com", access: "read" },
    ],
});

export interface FakeCall {
    op: "list" | "get" | "insert" | "patch" | "remove";
    calendarId: string;
    eventId?: string;
    event?: calendar_v3.Schema$Event;
}

export class FakeBackend implements CalendarBackend {
    readonly calls: FakeCall[] = [];
    events = new Map<string, calendar_v3.Schema$Event[]>();
    // Events returned by get(), by event id. Unknown ids get a plain event.
    stored = new Map<string, calendar_v3.Schema$Event>();
    private nextId = 1;

    list(p: { calendarId: string; maxResults: number }): Promise<{ items: calendar_v3.Schema$Event[]; more: boolean }> {
        this.calls.push({ op: "list", calendarId: p.calendarId });
        const all = this.events.get(p.calendarId) ?? [];
        return Promise.resolve({ items: all.slice(0, p.maxResults), more: all.length > p.maxResults });
    }

    get(calendarId: string, eventId: string): Promise<calendar_v3.Schema$Event> {
        this.calls.push({ op: "get", calendarId, eventId });
        return Promise.resolve(this.stored.get(eventId) ?? { id: eventId, summary: "existing" });
    }

    insert(calendarId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event> {
        this.calls.push({ op: "insert", calendarId, event });
        return Promise.resolve({ ...event, id: `evt${this.nextId++}` });
    }

    patch(calendarId: string, eventId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event> {
        this.calls.push({ op: "patch", calendarId, eventId, event });
        return Promise.resolve({
            id: eventId,
            summary: "existing",
            start: { date: "2026-12-01" },
            end: { date: "2026-12-02" },
            ...event,
        });
    }

    remove(calendarId: string, eventId: string): Promise<void> {
        this.calls.push({ op: "remove", calendarId, eventId });
        return Promise.resolve();
    }
}
