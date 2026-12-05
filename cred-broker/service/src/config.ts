// Broker configuration (non-secret, broker.json) and secrets (one file each).
//
// Non-secret settings such as the calendar list live in a JSON file.
// Podman mounts secrets as files under /run/secrets, not as environment
// variables. They do not appear in process environments or podman inspect.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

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
    tavilyApiKey: string;
    googleServiceAccount: ServiceAccountKey;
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
    tavilyApiKey: "tavily_api_key",
    googleServiceAccount: "google_service_account",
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
        tavilyApiKey: readSecret(dir, SECRET_FILES.tavilyApiKey),
        googleServiceAccount: sa.data,
        mcpClientToken: readSecret(dir, SECRET_FILES.mcpClientToken),
    };
    // setup_cred_broker.sh generates 32 random bytes.
    if (secrets.mcpClientToken.length < 32) {
        throw new Error("mcp_client_token is too short (< 32 chars)");
    }
    return secrets;
}
