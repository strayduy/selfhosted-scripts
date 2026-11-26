// One JSON object per line on stdout, so journald (`journalctl --user-unit
// broker`) holds a greppable audit trail. Never log secrets or request bodies.

export type LogFields = Record<string, string | number | boolean | null | undefined>;

export function log(event: string, fields: LogFields = {}): void {
    process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...fields })}\n`);
}
