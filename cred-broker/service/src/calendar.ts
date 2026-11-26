// Narrow calendar operations on top of Google Calendar.
//
// Everything that makes this "narrow" is enforced here, structurally:
//   - Calendars are addressed by configured label; the raw ID never comes
//     from the agent. Writes are only possible on `access: "write"` calendars.
//   - Events never carry attendees, conference data or attachments, and every
//     write uses sendUpdates=none, so the agent can't make Google email
//     anyone (closes the "invite attacker@example.com with your schedule in the
//     description" exfiltration path).
//   - Updates are partial patches that never touch attendees.

import { calendar, auth, type calendar_v3 } from "@googleapis/calendar";
import type { CalendarConfig, Config, ServiceAccountKey } from "./config.ts";
import { addDays, instantOf, parseTime, toEventTime, toRfc3339, type EventTime } from "./time.ts";

// Least privilege: events only. No ACLs, no calendar create/delete, no
// calendarList changes.
export const CALENDAR_SCOPES = ["https://www.googleapis.com/auth/calendar.events"];

export const MAX_RANGE_DAYS = 100;
export const MAX_DESCRIPTION_CHARS = 2000;

// The subset of the Google Calendar API this broker uses. Tests supply a fake.
export interface CalendarBackend {
    list(params: {
        calendarId: string;
        timeMin: string;
        timeMax: string;
        q?: string;
        maxResults: number;
    }): Promise<calendar_v3.Schema$Event[]>;
    insert(calendarId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event>;
    patch(calendarId: string, eventId: string, event: calendar_v3.Schema$Event): Promise<calendar_v3.Schema$Event>;
    remove(calendarId: string, eventId: string): Promise<void>;
}

export function googleBackend(key: ServiceAccountKey): CalendarBackend {
    // Build the JWT client from the two fields we validated, rather than
    // handing an arbitrary credential JSON to GoogleAuth.
    const client = new auth.JWT({ email: key.client_email, key: key.private_key, scopes: CALENDAR_SCOPES });
    const api = calendar({ version: "v3", auth: client });
    return {
        async list(p) {
            const res = await api.events.list({
                calendarId: p.calendarId,
                timeMin: p.timeMin,
                timeMax: p.timeMax,
                singleEvents: true,
                orderBy: "startTime",
                maxResults: p.maxResults,
                ...(p.q !== undefined ? { q: p.q } : {}),
            });
            return res.data.items ?? [];
        },
        async insert(calendarId, event) {
            const res = await api.events.insert({ calendarId, sendUpdates: "none", requestBody: event });
            return res.data;
        },
        async patch(calendarId, eventId, event) {
            const res = await api.events.patch({ calendarId, eventId, sendUpdates: "none", requestBody: event });
            return res.data;
        },
        async remove(calendarId, eventId) {
            await api.events.delete({ calendarId, eventId, sendUpdates: "none" });
        },
    };
}

export interface EventSummary {
    calendar: string;
    id: string;
    title: string;
    start: string;
    end: string;
    allDay: boolean;
    location?: string;
    description?: string;
    recurring: boolean;
    status?: string;
}

function timeString(t: calendar_v3.Schema$EventDateTime | undefined): string {
    return t?.date ?? t?.dateTime ?? "";
}

export function summarize(label: string, e: calendar_v3.Schema$Event): EventSummary {
    const summary: EventSummary = {
        calendar: label,
        id: e.id ?? "",
        title: e.summary ?? "(no title)",
        start: timeString(e.start),
        end: timeString(e.end),
        allDay: e.start?.date != null,
        recurring: e.recurringEventId != null || (e.recurrence?.length ?? 0) > 0,
    };
    if (e.location != null && e.location !== "") summary.location = e.location;
    if (e.description != null && e.description !== "") {
        summary.description =
            e.description.length > MAX_DESCRIPTION_CHARS
                ? `${e.description.slice(0, MAX_DESCRIPTION_CHARS)}…`
                : e.description;
    }
    if (e.status != null && e.status !== "confirmed") summary.status = e.status;
    return summary;
}

export interface EventFields {
    title?: string | undefined;
    start?: string | undefined;
    end?: string | undefined;
    location?: string | undefined;
    description?: string | undefined;
    recurrence?: string[] | undefined;
}

// Normalizes start/end: all-day events may omit `end` (defaults to a one-day
// event; Google's all-day end date is exclusive). Both ends must be the same
// kind, and end must be after start.
export function resolveTimes(
    start: string,
    end: string | undefined,
    timeZone: string,
): { start: EventTime; end: EventTime } {
    const s = parseTime(start);
    let endInput = end;
    if (endInput === undefined) {
        if (s.kind !== "date") throw new Error("end is required for timed events");
        endInput = addDays(s.date, 1);
    }
    const e = parseTime(endInput);
    if (s.kind !== e.kind) {
        throw new Error("start and end must both be dates (all-day) or both be date-times");
    }
    if (instantOf(endInput, timeZone) <= instantOf(start, timeZone)) {
        throw new Error("end must be after start");
    }
    return { start: toEventTime(start, timeZone), end: toEventTime(endInput, timeZone) };
}

export class CalendarService {
    private readonly byLabel: Map<string, CalendarConfig>;
    private readonly backend: CalendarBackend;
    private readonly timeZone: string;

    constructor(config: Pick<Config, "calendars" | "timezone">, backend: CalendarBackend) {
        this.byLabel = new Map(config.calendars.map((c) => [c.label, c]));
        this.backend = backend;
        this.timeZone = config.timezone;
    }

    calendars(): CalendarConfig[] {
        return [...this.byLabel.values()];
    }

    private get(label: string, needWrite: boolean): CalendarConfig {
        const cal = this.byLabel.get(label);
        if (cal === undefined) throw new Error(`unknown calendar: ${label}`);
        if (needWrite && cal.access !== "write") throw new Error(`calendar is read-only: ${label}`);
        return cal;
    }

    async listEvents(p: {
        calendars?: string[] | undefined;
        from: string;
        to: string;
        query?: string | undefined;
        maxResults: number;
    }): Promise<EventSummary[]> {
        const timeMin = toRfc3339(p.from, this.timeZone);
        const timeMax = toRfc3339(p.to, this.timeZone);
        const spanDays = (Date.parse(timeMax) - Date.parse(timeMin)) / 86_400_000;
        if (spanDays <= 0) throw new Error("`to` must be after `from`");
        if (spanDays > MAX_RANGE_DAYS) throw new Error(`range too long (max ${MAX_RANGE_DAYS} days)`);

        const labels = p.calendars ?? [...this.byLabel.keys()];
        const results = await Promise.all(
            labels.map(async (label) => {
                const cal = this.get(label, false);
                const items = await this.backend.list({
                    calendarId: cal.id,
                    timeMin,
                    timeMax,
                    maxResults: p.maxResults,
                    ...(p.query !== undefined ? { q: p.query } : {}),
                });
                return items.map((e) => summarize(label, e));
            }),
        );
        return results.flat().sort((a, b) => sortKey(a, this.timeZone) - sortKey(b, this.timeZone));
    }

    async createEvent(label: string, f: EventFields & { title: string; start: string }): Promise<EventSummary> {
        const cal = this.get(label, true);
        const times = resolveTimes(f.start, f.end, this.timeZone);
        const event: calendar_v3.Schema$Event = {
            summary: f.title,
            start: times.start,
            end: times.end,
            // Tag so humans (and a future, stricter policy) can tell which
            // events the agent created.
            extendedProperties: { private: { createdBy: "openclaw-broker" } },
        };
        if (f.location !== undefined) event.location = f.location;
        if (f.description !== undefined) event.description = f.description;
        if (f.recurrence !== undefined) event.recurrence = f.recurrence;
        return summarize(label, await this.backend.insert(cal.id, event));
    }

    async updateEvent(label: string, eventId: string, f: EventFields): Promise<EventSummary> {
        const cal = this.get(label, true);
        const patch: calendar_v3.Schema$Event = {};
        if (f.start !== undefined || f.end !== undefined) {
            if (f.start === undefined) throw new Error("start is required when changing times");
            const times = resolveTimes(f.start, f.end, this.timeZone);
            patch.start = times.start;
            patch.end = times.end;
        }
        if (f.title !== undefined) patch.summary = f.title;
        if (f.location !== undefined) patch.location = f.location;
        if (f.description !== undefined) patch.description = f.description;
        if (f.recurrence !== undefined) patch.recurrence = f.recurrence;
        if (Object.keys(patch).length === 0) throw new Error("nothing to update");
        return summarize(label, await this.backend.patch(cal.id, eventId, patch));
    }

    async deleteEvent(label: string, eventId: string): Promise<void> {
        const cal = this.get(label, true);
        await this.backend.remove(cal.id, eventId);
    }
}

function sortKey(e: EventSummary, timeZone: string): number {
    try {
        return instantOf(e.start, timeZone);
    } catch {
        return Number.MAX_SAFE_INTEGER;
    }
}
