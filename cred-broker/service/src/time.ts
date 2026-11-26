// Date/time helpers for calendar tool inputs.
//
// The agent passes either an all-day date (YYYY-MM-DD) or a local date-time
// (YYYY-MM-DDTHH:MM[:SS]) with an optional UTC offset. Local times without an
// offset are interpreted in the broker's configured time zone.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?(Z|[+-]\d{2}:\d{2})?$/;

export type ParsedTime =
    | { kind: "date"; date: string }
    | { kind: "datetime"; local: string; offset: string | undefined };

function validDate(date: string): boolean {
    const d = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(date);
}

export function parseTime(input: string): ParsedTime {
    if (DATE_RE.test(input)) {
        if (!validDate(input)) throw new Error(`invalid date: ${input}`);
        return { kind: "date", date: input };
    }
    const m = DATETIME_RE.exec(input);
    if (m === null) {
        throw new Error(`invalid time "${input}": use YYYY-MM-DD or YYYY-MM-DDTHH:MM[:SS][offset]`);
    }
    const [, date = "", hh = "", mm = "", ss = "00", offset] = m;
    if (!validDate(date) || Number(hh) > 23 || Number(mm) > 59 || Number(ss) > 59) {
        throw new Error(`invalid time: ${input}`);
    }
    return { kind: "datetime", local: `${date}T${hh}:${mm}:${ss}`, offset };
}

// Offset of `timeZone` from UTC at the given instant, in milliseconds.
export function zoneOffsetMs(instant: number, timeZone: string): number {
    const parts = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    }).formatToParts(new Date(instant));
    const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value);
    const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
    return asUtc - Math.floor(instant / 1000) * 1000;
}

// Converts a wall-clock local time in `timeZone` to a UTC instant. For times
// skipped by a DST jump this picks a nearby valid instant, which is fine for
// a search-range boundary.
export function zonedToUtc(local: string, timeZone: string): number {
    const naive = Date.parse(`${local}Z`);
    let guess = naive - zoneOffsetMs(naive, timeZone);
    guess = naive - zoneOffsetMs(guess, timeZone);
    return guess;
}

// RFC 3339 instant for an events.list timeMin/timeMax boundary.
export function toRfc3339(input: string, timeZone: string): string {
    const t = parseTime(input);
    if (t.kind === "date") return new Date(zonedToUtc(`${t.date}T00:00:00`, timeZone)).toISOString();
    if (t.offset !== undefined) return new Date(`${t.local}${t.offset}`).toISOString();
    return new Date(zonedToUtc(t.local, timeZone)).toISOString();
}

// Google Calendar EventDateTime for an event start/end.
export interface EventTime {
    date?: string;
    dateTime?: string;
    timeZone?: string;
}

export function toEventTime(input: string, timeZone: string): EventTime {
    const t = parseTime(input);
    if (t.kind === "date") return { date: t.date };
    if (t.offset !== undefined) return { dateTime: `${t.local}${t.offset}` };
    return { dateTime: t.local, timeZone };
}

export function addDays(date: string, days: number): string {
    const d = new Date(`${date}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
}

// Comparable instant for validating start < end.
export function instantOf(input: string, timeZone: string): number {
    return Date.parse(toRfc3339(input, timeZone));
}
