// Entrypoint. Reads config + secrets, then serves on 0.0.0.0:<port> inside the
// container; the host side of the Podman port mapping decides whether that's
// the Tailscale IP or loopback.
//
// Environment:
//   CRED_BROKER_CONFIG      path to broker.json (default /etc/broker/broker.json)
//   CRED_BROKER_SECRETS_DIR directory of secret files (default /run/secrets)

import { googleBackend, CalendarService } from "./calendar.ts";
import { loadConfig, loadSecrets } from "./config.ts";
import { log } from "./log.ts";
import { RateLimiter } from "./ratelimit.ts";
import { tavilySearch } from "./search.ts";
import { createCredBrokerServer } from "./server.ts";

const HOUR_MS = 60 * 60 * 1000;

function main(): void {
    const config = loadConfig(process.env["CRED_BROKER_CONFIG"] ?? "/etc/broker/broker.json");
    const secrets = loadSecrets(process.env["CRED_BROKER_SECRETS_DIR"] ?? "/run/secrets");

    const server = createCredBrokerServer({
        tools: {
            calendar: new CalendarService(config, googleBackend(secrets.googleServiceAccount)),
            search: tavilySearch(secrets.tavilyApiKey, config.search.upstream),
            searchMaxResults: config.search.maxResults,
            timezone: config.timezone,
            writeLimiter: new RateLimiter(config.limits.calendarWritesPerHour, HOUR_MS),
            searchLimiter: new RateLimiter(config.limits.searchesPerHour, HOUR_MS),
        },
        anthropic: {
            upstream: config.anthropic.upstream,
            apiKey: secrets.anthropicApiKey,
            allowedModels: config.anthropic.allowedModels,
            allowedBetas: config.anthropic.allowedBetas,
            maxRequestBytes: config.anthropic.maxRequestBytes,
        },
        anthropicClientToken: secrets.anthropicClientToken,
        mcpClientToken: secrets.mcpClientToken,
    });

    // Long model streams can take minutes; don't let Node cut them off.
    server.requestTimeout = 0;
    server.headersTimeout = 30_000;

    server.listen(config.port, "0.0.0.0", () => {
        log("startup", {
            port: config.port,
            calendars: config.calendars.map((c) => `${c.label}:${c.access}`).join(","),
            models: config.anthropic.allowedModels.join(","),
            serviceAccount: secrets.googleServiceAccount.client_email,
        });
    });

    const shutdown = (signal: string): void => {
        log("shutdown", { signal });
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on("SIGTERM", () => {
        shutdown("SIGTERM");
    });
    process.on("SIGINT", () => {
        shutdown("SIGINT");
    });
}

try {
    main();
} catch (err) {
    log("fatal", { error: err instanceof Error ? err.message : String(err) });
    process.exit(1);
}
