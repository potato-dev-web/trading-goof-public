export type Level = 'trade' | 'buy' | 'win' | 'loss' | 'info' | 'warn' | 'error';
const ICON: Record<Level, string> = { trade: ':chart_with_upwards_trend:', buy: ':moneybag:', win: ':large_green_circle: :arrow_up:', loss: ':small_red_triangle_down:', info: ':information_source:', warn: ':warning:', error: ':rotating_light:' };

type Sender = (body: unknown) => Promise<void>;

/** Max 1 msg per minIntervalMs; overflow is batched into one message. No webhook = log only. */
export class Notifier {
  private buf: string[] = [];
  private lastSent = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private webhook: string, private minIntervalMs = 1000,
    private now: () => number = Date.now,
    private send: Sender = async (body) => { await fetch(webhook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); },
    private log: (s: string) => void = (s) => console.log(s)) {}

  format(level: Level, text: string, fields?: Record<string, string | number>): string {
    const f = fields ? '\n' + Object.entries(fields).map(([k, v]) => `*${k}*: ${v}`).join(' | ') : '';
    return `${ICON[level]} ${text}${f}`;
  }

  notify(level: Level, text: string, fields?: Record<string, string | number>) {
    const line = this.format(level, text, fields);
    this.log(`[slack:${level}] ${text}`);
    if (!this.webhook) return;
    this.buf.push(line);
    this.flush();
  }

  private flush() {
    if (this.timer || !this.buf.length) return;
    const wait = this.lastSent + this.minIntervalMs - this.now();
    if (wait > 0) { this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait); return; }
    const text = this.buf.length === 1 ? this.buf[0] : `${this.buf.length} messages:\n` + this.buf.join('\n');
    this.buf = [];
    this.lastSent = this.now();
    this.send({ text }).catch((e) => this.log(`slack send failed: ${e}`));
  }
}
