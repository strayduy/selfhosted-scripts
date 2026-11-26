import assert from "node:assert/strict";
import { test } from "node:test";
import { CalendarService, patchTime, resolveTimes } from "./calendar.ts";
import { FakeBackend, TEST_CONFIG } from "./testing/fakes.ts";

const TZ = TEST_CONFIG.timezone;

test("resolveTimes defaults all-day end to the next day", () => {
    assert.deepEqual(resolveTimes("2026-12-03", undefined, TZ), {
        start: { date: "2026-12-03" },
        end: { date: "2026-12-04" },
    });
});

test("resolveTimes rejects mixed kinds, missing timed end and end <= start", () => {
    assert.throws(() => resolveTimes("2026-12-03", "2026-12-03T10:00", TZ), /both/);
    assert.throws(() => resolveTimes("2026-12-03T09:00", undefined, TZ), /end is required/);
    assert.throws(() => resolveTimes("2026-12-03T09:00", "2026-12-03T09:00", TZ), /after start/);
});

test("createEvent writes only to writable calendars and never adds guests", async () => {
    const backend = new FakeBackend();
    const svc = new CalendarService(TEST_CONFIG, backend);

    const created = await svc.createEvent("family", {
        title: "Dinner",
        start: "2026-12-03T18:00",
        end: "2026-12-03T19:30",
        description: "Tacos",
    });
    assert.equal(created.title, "Dinner");
    const call = backend.calls.at(-1);
    assert.equal(call?.op, "insert");
    assert.equal(call.calendarId, "family@group.calendar.google.com");
    assert.equal(call.event?.attendees, undefined);
    assert.deepEqual(call.event?.start, { dateTime: "2026-12-03T18:00:00", timeZone: TZ });

    // Explicit offsets still get a zone: Google needs one for recurrences.
    await svc.createEvent("family", {
        title: "Yoga",
        start: "2026-12-03T18:00-05:00",
        end: "2026-12-03T19:00-05:00",
        recurrence: ["RRULE:FREQ=WEEKLY;COUNT=4"],
    });
    const recurring = backend.calls.at(-1);
    assert.deepEqual(recurring?.event?.start, { dateTime: "2026-12-03T18:00:00-05:00", timeZone: TZ });
    assert.deepEqual(recurring.event.end, { dateTime: "2026-12-03T19:00:00-05:00", timeZone: TZ });

    await svc.createEvent("family", { title: "Holiday", start: "2026-12-24" });
    assert.deepEqual(backend.calls.at(-1)?.event?.start, { date: "2026-12-24" });

    await assert.rejects(svc.createEvent("alex", { title: "x", start: "2026-12-03" }), /read-only/);
    await assert.rejects(svc.createEvent("nope", { title: "x", start: "2026-12-03" }), /unknown calendar/);
});

test("updateEvent patches only the given fields", async () => {
    const backend = new FakeBackend();
    const svc = new CalendarService(TEST_CONFIG, backend);
    await svc.updateEvent("family", "abc", { title: "Renamed" });
    assert.deepEqual(backend.calls.at(-1)?.event, { summary: "Renamed" });
    await assert.rejects(svc.updateEvent("family", "abc", {}), /nothing to update/);
    await assert.rejects(svc.updateEvent("family", "abc", { end: "2026-12-04" }), /start is required/);
});

test("updateEvent clears the other time kind when switching all-day <-> timed", async () => {
    const backend = new FakeBackend();
    const svc = new CalendarService(TEST_CONFIG, backend);

    await svc.updateEvent("family", "abc", { start: "2026-12-03T18:00", end: "2026-12-03T19:00" });
    assert.deepEqual(backend.calls.at(-1)?.event?.start, {
        date: null,
        dateTime: "2026-12-03T18:00:00",
        timeZone: TZ,
    });

    await svc.updateEvent("family", "abc", { start: "2026-12-03" });
    assert.deepEqual(backend.calls.at(-1)?.event?.start, { date: "2026-12-03", dateTime: null, timeZone: null });
    assert.deepEqual(backend.calls.at(-1)?.event?.end, { date: "2026-12-04", dateTime: null, timeZone: null });

    // Offset times still get a zone, which Google needs for recurrences.
    assert.deepEqual(patchTime({ dateTime: "2026-12-03T18:00:00-05:00" }, TZ), {
        date: null,
        dateTime: "2026-12-03T18:00:00-05:00",
        timeZone: TZ,
    });
});

test("events with guests can't be updated or deleted", async () => {
    const backend = new FakeBackend();
    backend.stored.set("shared", { id: "shared", attendees: [{ email: "someone@example.com" }] });
    const svc = new CalendarService(TEST_CONFIG, backend);

    await assert.rejects(svc.updateEvent("family", "shared", { description: "secret" }), /has guests/);
    await assert.rejects(svc.deleteEvent("family", "shared"), /has guests/);
    assert.ok(!backend.calls.some((c) => c.op === "patch" || c.op === "remove"));

    await svc.deleteEvent("family", "mine");
    assert.equal(backend.calls.at(-1)?.op, "remove");
});

test("listEvents spans calendars, sorts by start and limits the range", async () => {
    const backend = new FakeBackend();
    backend.events.set("family@group.calendar.google.com", [
        { id: "b", summary: "Later", start: { dateTime: "2026-12-03T20:00:00-08:00" }, end: { dateTime: "2026-12-03T21:00:00-08:00" } },
    ]);
    backend.events.set("alex@example.com", [
        { id: "a", summary: "Earlier", start: { date: "2026-12-03" }, end: { date: "2026-12-04" }, description: "x".repeat(5000) },
    ]);
    const svc = new CalendarService(TEST_CONFIG, backend);
    const { events, truncated } = await svc.listEvents({ from: "2026-12-01", to: "2026-12-10", maxResults: 50 });
    assert.equal(truncated, false);
    assert.deepEqual(
        events.map((e) => [e.calendar, e.title, e.allDay]),
        [
            ["alex", "Earlier", true],
            ["family", "Later", false],
        ],
    );
    assert.ok((events[0]?.description?.length ?? 0) <= 2001);

    // The cap applies to the merged list; the earliest events are kept.
    const capped = await svc.listEvents({ from: "2026-12-01", to: "2026-12-10", maxResults: 1 });
    assert.deepEqual(
        capped.events.map((e) => e.title),
        ["Earlier"],
    );
    assert.equal(capped.truncated, true);

    await assert.rejects(svc.listEvents({ from: "2026-01-01", to: "2026-12-31", maxResults: 10 }), /range too long/);
    await assert.rejects(svc.listEvents({ from: "2026-12-05", to: "2026-12-01", maxResults: 10 }), /after/);
});
