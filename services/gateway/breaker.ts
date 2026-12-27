/**
 * Circuit breaker, one per model.
 *   closed    -> requests flow. 5 failures within 30s opens it.
 *   open      -> requests skip this model instantly for 15s, so callers don't wait on a dead provider.
 *   half-open -> exactly one probe is let through. Success closes the circuit; failure reopens it.
 */
export type State = "closed" | "open" | "half-open";
export class Breaker {
  private failures: number[] = [];
  private openedAt = 0;
  private probeAt = 0;
  state: State = "closed";
  readonly threshold: number; readonly windowMs: number; readonly coolMs: number; private now: () => number;
  constructor(threshold = 5, windowMs = 30_000, coolMs = 15_000, now = Date.now) {
    this.threshold = threshold; this.windowMs = windowMs; this.coolMs = coolMs; this.now = now;
  }
  allow(): boolean {
    if (this.state === "closed") return true;
    if (this.state === "open" && this.now() - this.openedAt >= this.coolMs) { this.state = "half-open"; this.probeAt = 0; }
    // A probe that never reported back (client hung up) must not wedge the breaker, hence the timeout.
    if (this.state === "half-open" && (this.probeAt === 0 || this.now() - this.probeAt > 60_000)) { this.probeAt = this.now(); return true; }
    return false;
  }
  success() { this.state = "closed"; this.failures = []; this.probeAt = 0; }
  failure() {
    const t = this.now();
    if (this.state === "half-open") return this.open(t);
    this.failures = this.failures.filter((x) => t - x < this.windowMs);
    this.failures.push(t);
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
