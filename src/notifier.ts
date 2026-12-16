import { log } from './logger.js';

/**
 * Slack alerts through an Incoming Webhook (SLACK_WEBHOOK_URL in .env).
 * Messages are queued and sent ~1 per second to respect Slack's webhook rate limit.
 * Never throws: a Slack outage must not stop trading.
 */
export class Notifier {
  private queue: string[] = [];
  private sending = false;

  constructor(
    private webhookUrl: string | undefined,
    /** Put in front of every message (e.g. "[DIP]"), so one Slack channel can tell instances apart. */
    private prefix = '',
  ) {}

  get enabled() {
    return Boolean(this.webhookUrl);
  }

  /** Messages dropped because Slack was down long enough for the queue to fill. */
  dropped = 0;
  static readonly MAX_QUEUE = 200;

  send(text: string) {
    if (!this.webhookUrl) return;
    if (this.queue.length >= Notifier.MAX_QUEUE) {
      this.queue.shift(); // keep the newest messages; memory stays bounded during a Slack outage
      this.dropped++;
    }
    this.queue.push(this.prefix ? `${this.prefix} ${text}` : text);
    if (!this.sending) void this.drain();
  }

  /** Wait until queued messages are sent (used on shutdown). */
  async flush(timeoutMs = 5000) {
    const end = Date.now() + timeoutMs;
    while ((this.sending || this.queue.length) && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  private async drain() {
    this.sending = true;
    while (this.queue.length) {
      const text = this.queue.shift()!;
      try {
        const res = await fetch(this.webhookUrl!, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text }),
          signal: AbortSignal.timeout(5000),
        });
        if (res.status === 429) {
          const wait = Number(res.headers.get('retry-after') ?? 1) * 1000;
          this.queue.unshift(text);
          await new Promise((r) => setTimeout(r, wait));
          continue;
        }
        if (!res.ok) log.warn(`slack webhook ${res.status}: ${await res.text()}`);
      } catch (e) {
        log.warn('slack send failed:', e instanceof Error ? e.message : e);
      }
      await new Promise((r) => setTimeout(r, 1100));
    }
    this.sending = false;
  }
}
