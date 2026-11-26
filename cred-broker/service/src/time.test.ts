import assert from "node:assert/strict";
import { test } from "node:test";
import { addDays, parseTime, toEventTime, toRfc3339, zonedToUtc } from "./time.ts";

const LA = "America/Los_Angeles";

test("parseTime accepts dates and local/offset date-times", () => {
    assert.deepEqual(parseTime("2026-12-03"), { kind: "date", date: "2026-12-03" });
    assert.deepEqual(parseTime("2026-12-03T18:30"), {
        kind: "datetime",
        local: "2026-12-03T18:30:00",
        offset: undefined,
    });
    assert.deepEqual(parseTime("2026-12-03T18:30:15-08:00"), {
        kind: "datetime",
        local: "2026-12-03T18:30:15",
        offset: "-08:00",
    });
});

test("parseTime rejects garbage and impossible dates", () => {
    for (const bad of ["tomorrow", "2026-02-30", "2026-12-03T25:00", "2026-12-03 18:00", ""]) {
        assert.throws(() => parseTime(bad), Error, bad);
    }
});

test("zonedToUtc handles standard and daylight time", () => {
    // PST (UTC-8) in December, PDT (UTC-7) in July.
    assert.equal(new Date(zonedToUtc("2026-12-03T18:00:00", LA)).toISOString(), "2026-12-04T02:00:00.000Z");
    assert.equal(new Date(zonedToUtc("2026-07-03T18:00:00", LA)).toISOString(), "2026-07-04T01:00:00.000Z");
});

test("toRfc3339 converts dates, local times and offsets", () => {
    assert.equal(toRfc3339("2026-12-03", LA), "2026-12-03T08:00:00.000Z");
    assert.equal(toRfc3339("2026-12-03T09:00", LA), "2026-12-03T17:00:00.000Z");
    assert.equal(toRfc3339("2026-12-03T09:00Z", LA), "2026-12-03T09:00:00.000Z");
});

test("toEventTime keeps local times in the household zone", () => {
    assert.deepEqual(toEventTime("2026-12-03", LA), { date: "2026-12-03" });
    assert.deepEqual(toEventTime("2026-12-03T09:00", LA), { dateTime: "2026-12-03T09:00:00", timeZone: LA });
    assert.deepEqual(toEventTime("2026-12-03T09:00+01:00", LA), { dateTime: "2026-12-03T09:00:00+01:00" });
});

test("addDays crosses month and year boundaries", () => {
    assert.equal(addDays("2026-12-31", 1), "2027-01-01");
    assert.equal(addDays("2028-02-28", 1), "2028-02-29");
});
