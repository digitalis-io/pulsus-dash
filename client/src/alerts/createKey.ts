/**
 * The rule editor's Idempotency-Key (#629): one per draft, sent with every create of it, so a
 * create sent again after its answer was lost answers the rule it made instead of a second one.
 * 128 random bits as 32 lower-case hex digits; `getRandomValues` also works outside a secure
 * context.
 */
export function newCreateKey(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}
