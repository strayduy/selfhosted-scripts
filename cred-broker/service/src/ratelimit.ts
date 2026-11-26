// Sliding-window counter: at most `limit` events in any `windowMs` span.
// In-memory only; a restart resets it, which is fine for a damage cap.
export class RateLimiter {
    private readonly events: number[] = [];
    private readonly limit: number;
    private readonly windowMs: number;
    private readonly now: () => number;

    constructor(limit: number, windowMs: number, now: () => number = Date.now) {
        this.limit = limit;
        this.windowMs = windowMs;
        this.now = now;
    }

    // Records an event and returns true, or returns false if over the limit.
    tryTake(): boolean {
        const t = this.now();
        while (this.events.length > 0 && (this.events[0] ?? 0) <= t - this.windowMs) {
            this.events.shift();
        }
        if (this.events.length >= this.limit) return false;
        this.events.push(t);
        return true;
    }
}
