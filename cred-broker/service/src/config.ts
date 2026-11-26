// Broker configuration (non-secret, broker.json) and secrets (one file each).
//
// Non-secret settings live in a JSON file so changing the calendar list or the
// model allowlist is a config edit, not a secret rotation. Secrets are mounted
// by Podman as files under /run/secrets (never environment variables, so they
// don't show up in `podman inspect`, /proc/*/environ or child processes).

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DEFAULT_ALLOWED_BETAS } from "./anthropic.ts";

const calendarSchema = z.object({
    // Short, stable handle the agent uses instead of the raw calendar ID
    // (which is usually an email address).
    label: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "lowercase letters, digits, dashes"),
    id: z.string().min(1),
    access: z.enum(["read", "write"]),
    description: z.string().max(200).optional(),
});

export const configSchema = z
    .object({
        port: z.number().int().min(1).max(65535).default(8787),
        timezone: z.string().refine(isValidTimeZone, "unknown IANA time zone"),
        calendars: z.array(calendarSchema).min(1),
        anthropic: z
            .object({
                upstream: z.url().default("https://api.anthropic.com"),
                // Shell-style globs matched against the request's `model`.
                allowedModels: z
                    .array(z.string().min(1))
                    .min(1)
                    .default(["claude-sonnet-*", "claude-haiku-*"]),
                // Exact `anthropic-beta` flags passed through; others are
                // dropped. Only add flags that don't make Anthropic fetch or
                // run anything (see anthropic.ts).
                allowedBetas: z
                    .array(z.string().regex(/^[a-z0-9-]+$/))
                    .default([...DEFAULT_ALLOWED_BETAS]),
                maxRequestBytes: z
                    .number()
                    .int()
                    .positive()
                    .default(20 * 1024 * 1024),
            })
            .prefault({}),
        search: z
            .object({
                upstream: z.url().default("https://api.tavily.com"),
                maxResults: z.number().int().min(1).max(10).default(5),
            })
            .prefault({}),
        limits: z
            .object({
                // Caps how much damage a hijacked agent can do per hour.
                calendarWritesPerHour: z.number().int().min(0).default(30),
                searchesPerHour: z.number().int().min(0).default(60),
            })
            .prefault({}),
    })
    .superRefine((cfg, ctx) => {
        const seen = new Set<string>();
        for (const cal of cfg.calendars) {
            if (seen.has(cal.label)) {
                ctx.addIssue({
                    code: "custom",
                    message: `duplicate calendar label: ${cal.label}`,
                });
            }
            seen.add(cal.label);
        }
    });

export type Config = z.infer<typeof configSchema>;
export type CalendarConfig = z.infer<typeof calendarSchema>;

export interface Secrets {
    anthropicApiKey: string;
    tavilyApiKey: string;
    googleServiceAccount: ServiceAccountKey;
    anthropicClientToken: string;
    mcpClientToken: string;
}

const serviceAccountSchema = z.looseObject({
    type: z.literal("service_account"),
    client_email: z.string().min(1),
    private_key: z.string().includes("PRIVATE KEY"),
});
export type ServiceAccountKey = z.infer<typeof serviceAccountSchema>;

// File names under the secrets directory. Keep in sync with setup_cred_broker.sh.
export const SECRET_FILES = {
    anthropicApiKey: "anthropic_api_key",
    tavilyApiKey: "tavily_api_key",
    googleServiceAccount: "google_service_account",
    anthropicClientToken: "anthropic_client_token",
    mcpClientToken: "mcp_client_token",
} as const;

export function isValidTimeZone(tz: string): boolean {
    try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

export function parseConfig(raw: unknown): Config {
    const result = configSchema.safeParse(raw);
    if (!result.success) {
        throw new Error(`invalid broker config:\n${z.prettifyError(result.error)}`);
    }
    return result.data;
}

export function loadConfig(path: string): Config {
    let raw: unknown;
    try {
        raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (err) {
        throw new Error(`cannot read broker config ${path}: ${String(err)}`, { cause: err });
    }
    return parseConfig(raw);
}

function readSecret(dir: string, name: string): string {
    const path = join(dir, name);
    let value: string;
    try {
        value = readFileSync(path, "utf8").trim();
    } catch (err) {
        throw new Error(`missing secret ${path}`, { cause: err });
    }
    if (value === "") throw new Error(`secret ${path} is empty`);
    return value;
}

export function loadSecrets(dir: string): Secrets {
    const saRaw = readSecret(dir, SECRET_FILES.googleServiceAccount);
    let saJson: unknown;
    try {
        saJson = JSON.parse(saRaw);
    } catch {
        throw new Error("google_service_account secret is not valid JSON");
    }
    const sa = serviceAccountSchema.safeParse(saJson);
    if (!sa.success) {
        throw new Error("google_service_account secret is not a service-account key");
    }

    const secrets: Secrets = {
        anthropicApiKey: readSecret(dir, SECRET_FILES.anthropicApiKey),
        tavilyApiKey: readSecret(dir, SECRET_FILES.tavilyApiKey),
        googleServiceAccount: sa.data,
        anthropicClientToken: readSecret(dir, SECRET_FILES.anthropicClientToken),
        mcpClientToken: readSecret(dir, SECRET_FILES.mcpClientToken),
    };
    // Tokens are compared in constant time, but a short token is guessable
    // regardless. setup_cred_broker.sh generates 32 random bytes.
    for (const [name, token] of [
        ["anthropic_client_token", secrets.anthropicClientToken],
        ["mcp_client_token", secrets.mcpClientToken],
    ] as const) {
        if (token.length < 32) throw new Error(`${name} is too short (< 32 chars)`);
    }
    if (secrets.anthropicClientToken === secrets.mcpClientToken) {
        throw new Error("anthropic and MCP client tokens must differ");
    }
    return secrets;
}
