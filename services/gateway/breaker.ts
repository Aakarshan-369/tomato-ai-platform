/**
 * Circuit breaker, one per model.
 *   closed    -> requests flow. 5 failure points within 60s open it. An error is 1 point; a timeout is 3, because it costs a user
 *                12 seconds. (Counting both as 1, a hanging provider failed too slowly to ever reach the limit.)
 *   open      -> requests skip this model instantly for 15s, so callers don't wait on a dead provider.
 *   half-open -> exactly one probe is let through. Success closes the circuit; failure reopens it for twice as long, up to 2 minutes.
 */
export type State = "closed" | "open" | "half-open";
export class Breaker {
  private failures: number[] = [];
  private openedAt = 0;
  private probeAt = 0;
  private wait = 0;
  state: State = "closed";
  readonly threshold: number; readonly windowMs: number; readonly coolMs: number; private now: () => number;
  constructor(threshold = 5, windowMs = 60_000, coolMs = 15_000, now = Date.now) {
    this.threshold = threshold; this.windowMs = windowMs; this.coolMs = coolMs; this.now = now; this.wait = coolMs;
  }
  allow(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open" && this.now() - this.openedAt >= this.wait) { this.state = "half-open"; this.probeAt = 0; }
    // A probe that never reported back (client hung up) must not wedge the breaker, hence the timeout.
    if (this.state === "half-open" && (this.probeAt === 0 || this.now() - this.probeAt > 60_000)) { this.probeAt = this.now(); return true; }
    return false;
  }
  success() { this.state = "closed"; this.failures = []; this.probeAt = 0; this.wait = this.coolMs; }
  failure(points = 1) {
    const t = this.now();
    if (this.state === "half-open") { this.wait = Math.min(this.wait * 2, 120_000); return this.open(t); }
    if (this.state === "open") return;               // a request that started before it opened
    this.failures = this.failures.filter((x) => t - x < this.windowMs);
    for (let i = 0; i < points; i++) this.failures.push(t);
    if (this.failures.length >= this.threshold) this.open(t);
  }
  /** The probe ended without telling us anything about provider health. */
  release() { this.probeAt = 0; }
  private open(t: number) { this.state = "open"; this.openedAt = t; this.failures = []; this.probeAt = 0; }
}

const breakers = new Map<string, Breaker>();
export function breakerFor(key: string) {
  let b = breakers.get(key);
  if (!b) { if (breakers.size > 2000) breakers.clear(); breakers.set(key, (b = new Breaker())); }
  return b;
}
export const breakerStates = () => Object.fromEntries([...breakers].filter(([k]) => !k.startsWith("chaos:")).map(([k, b]) => [k, b.state]));
