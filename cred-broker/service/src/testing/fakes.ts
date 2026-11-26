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
    op: "list" | "insert" | "patch" | "remove";
    calendarId: string;
    eventId?: string;
    event?: calendar_v3.Schema$Event;
}

export class FakeBackend implements CalendarBackend {
    readonly calls: FakeCall[] = [];
    events = new Map<string, calendar_v3.Schema$Event[]>();
    private nextId = 1;

    list(p: { calendarId: string }): Promise<calendar_v3.Schema$Event[]> {
        this.calls.push({ op: "list", calendarId: p.calendarId });
        return Promise.resolve(this.events.get(p.calendarId) ?? []);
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
