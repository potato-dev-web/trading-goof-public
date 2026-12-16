/** Token bucket that QUEUES (never drops). Injected clock for tests. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private queue: (() => void)[] = [];
  private waiting = false;
  constructor(public readonly ratePerSec: number, private now: () => number = Date.now,
    private sleep: (ms: number, cb: () => void) => ReturnType<typeof setTimeout> = (ms, cb) => setTimeout(cb, ms)) {
    this.tokens = ratePerSec;
    this.last = now();
  }
  private refill() {
    const t = this.now();
    this.tokens = Math.min(this.ratePerSec, this.tokens + ((t - this.last) / 1000) * this.ratePerSec);
    this.last = t;
  }
  acquire(): Promise<void> {
    return new Promise((res) => { this.queue.push(res); this.drain(); });
  }
  private drain() {
    if (this.waiting) return;
    this.refill();
    while (this.queue.length && this.tokens >= 1) { this.tokens -= 1; this.queue.shift()!(); }
    if (this.queue.length) {
      const wait = Math.max(1, ((1 - this.tokens) / this.ratePerSec) * 1000);
      this.waiting = true;
      this.sleep(wait, () => { this.waiting = false; this.drain(); });
    }
  }
  get pending() { return this.queue.length; }
}
