import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

// Constant-time token comparison. Hashing first makes both buffers the same
// length, so the comparison doesn't leak the expected token's length either.
export function tokenMatches(presented: string | undefined, expected: string): boolean {
    if (presented === undefined || presented === "") return false;
    const a = createHash("sha256").update(presented).digest();
    const b = createHash("sha256").update(expected).digest();
    return timingSafeEqual(a, b);
}

export function bearerToken(headers: IncomingHttpHeaders): string | undefined {
    const value = headers.authorization;
    if (value === undefined) return undefined;
    const match = /^Bearer\s+(\S+)\s*$/i.exec(value);
    return match?.[1];
}

// The Anthropic SDK sends its API key as `x-api-key`; some clients use a
// bearer token instead. Accept either.
export function anthropicClientToken(headers: IncomingHttpHeaders): string | undefined {
    const apiKey = headers["x-api-key"];
    if (typeof apiKey === "string" && apiKey !== "") return apiKey;
    return bearerToken(headers);
}
