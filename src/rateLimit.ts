/**
 * Spaces calls so a free API's per-minute limit is never exceeded. `take()` resolves when the caller may go;
 * `pause(ms)` pushes everyone back (after a 429). Clock and sleep are injectable for tests.
 */
export class RateLimiter {
  private nextAt = 0;
  private readonly gap: number;

  constructor(
    perMin: number,
    private now: () => number = Date.now,
    private sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    this.gap = 60_000 / perMin;
  }

  async take(): Promise<void> {
    const t = this.now();
    const at = Math.max(t, this.nextAt);
    this.nextAt = at + this.gap;
    if (at > t) await this.sleep(at - t);
  }

  pause(ms: number) {
    this.nextAt = Math.max(this.nextAt, this.now() + ms);
  }
}
