import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadSecrets, parseConfig, SECRET_FILES } from "./config.ts";

test("parseConfig fills defaults", () => {
    const cfg = parseConfig({
        timezone: "America/New_York",
        calendars: [{ label: "family", id: "x@group.calendar.google.com", access: "write" }],
    });
    assert.equal(cfg.port, 8787);
    assert.equal(cfg.limits.calendarWritesPerHour, 30);
});

test("parseConfig keeps calendar settings from an older broker config", () => {
    const calendars = [{ label: "family", id: "family-id", access: "write" }];
    const cfg = parseConfig({
        timezone: "UTC",
        calendars,
        anthropic: { allowedModels: ["claude-sonnet-*"] },
    });
    assert.deepEqual(cfg.calendars, calendars);
    assert.equal(Object.hasOwn(cfg, "anthropic"), false);
});

test("parseConfig rejects bad zones, labels and duplicates", () => {
    const cal = { label: "family", id: "x", access: "write" };
    assert.throws(() => parseConfig({ timezone: "Mars/Olympus", calendars: [cal] }), /time zone/);
    assert.throws(() => parseConfig({ timezone: "UTC", calendars: [{ ...cal, label: "Family!" }] }));
    assert.throws(() => parseConfig({ timezone: "UTC", calendars: [cal, cal] }), /duplicate/);
    assert.throws(() => parseConfig({ timezone: "UTC", calendars: [] }));
});

function secretsDir(overrides: Partial<Record<keyof typeof SECRET_FILES, string>> = {}): string {
    const dir = mkdtempSync(join(tmpdir(), "broker-secrets-"));
    const values: Record<keyof typeof SECRET_FILES, string> = {
        tavilyApiKey: "tvly-x",
        googleServiceAccount: JSON.stringify({
            type: "service_account",
            client_email: "sa@p.iam.gserviceaccount.com",
            private_key: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n",
        }),
        mcpClientToken: "b".repeat(43),
        ...overrides,
    };
    for (const [key, file] of Object.entries(SECRET_FILES)) {
        writeFileSync(join(dir, file), `${values[key as keyof typeof SECRET_FILES]}\n`);
    }
    return dir;
}

test("loadSecrets reads and validates the secret files", () => {
    const secrets = loadSecrets(secretsDir());
    assert.equal(secrets.mcpClientToken, "b".repeat(43));
    assert.equal(secrets.googleServiceAccount.client_email, "sa@p.iam.gserviceaccount.com");
});

test("loadSecrets rejects weak tokens and non-service-account keys", () => {
    assert.throws(() => loadSecrets(secretsDir({ mcpClientToken: "short" })), /too short/);
    assert.throws(
        () => loadSecrets(secretsDir({ googleServiceAccount: '{"type":"authorized_user"}' })),
        /service-account/,
    );
    assert.throws(() => loadSecrets(secretsDir({ tavilyApiKey: "" })), /empty/);
});
