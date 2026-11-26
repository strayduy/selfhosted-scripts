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

    // Gives back the most recently taken slot (e.g. the action failed and did
    // nothing). With concurrent callers it may return a different caller's
    // slot; the count, which is all that matters, is the same.
    refund(): void {
        this.events.pop();
    }
}
