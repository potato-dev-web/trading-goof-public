import WebSocket from 'ws';
import { z } from 'zod';

/** Free streams only: new tokens + migrations. Trades come from the curve poller (no metered stream). */
export const NewTokenEv = z.object({ mint: z.string(), signature: z.string().optional(), symbol: z.string().optional(),
  traderPublicKey: z.string().optional(), bondingCurve: z.string().optional(),
  vSolInBondingCurve: z.number().optional(), vTokensInBondingCurve: z.number().optional(), marketCapSol: z.number().optional() }).passthrough();
export const MigrationEv = z.object({ mint: z.string(), signature: z.string().optional() }).passthrough();

export type FeedEvent =
  | { kind: 'new'; ts: number; ev: z.infer<typeof NewTokenEv> }
  | { kind: 'migrate'; ts: number; ev: z.infer<typeof MigrationEv> };

export interface FeedOpts {
  url?: string; apiKey?: string; silentAlertSec: number; backoffMs?: number[];
  onEvent: (e: FeedEvent) => void; onAlert: (level: 'warn' | 'error', msg: string) => void;
  schemaCheckN?: number;
}

export function classify(raw: any): 'new' | 'migrate' | null {
  if (!raw || typeof raw !== 'object' || typeof raw.mint !== 'string') return null;
  if (raw.txType === 'create') return 'new';
  if (raw.txType === 'migrate') return 'migrate';
  return null;
}

export class PumpPortalFeed {
  private ws: WebSocket | null = null;
  private attempt = 0;
  private lastMsg = Date.now();
  private watchdog: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private checked = { new: 0, migrate: 0 };
  private schemaBroken = false;
  eventsLastMin = 0; private minuteBuf: number[] = [];
  constructor(private o: FeedOpts) {}

  start() {
    this.stopped = false;
    this.connect();
    this.watchdog = setInterval(() => {
      if (Date.now() - this.lastMsg > this.o.silentAlertSec * 1000) {
        this.o.onAlert('warn', `feed silent for ${this.o.silentAlertSec}s, reconnecting`);
        this.lastMsg = Date.now();
        this.ws?.terminate();
      }
    }, 5000);
  }
  stop() { this.stopped = true; if (this.watchdog) clearInterval(this.watchdog); this.ws?.close(); }

  rate(): number { const c = Date.now() - 60_000; this.minuteBuf = this.minuteBuf.filter((t) => t > c); return this.minuteBuf.length; }

  private connect() {
    const base = this.o.url ?? 'wss://pumpportal.fun/api/data';
    const ws = new WebSocket(this.o.apiKey ? `${base}?api-key=${this.o.apiKey}` : base);
    this.ws = ws;
    this.checked = { new: 0, migrate: 0 };
    ws.on('open', () => {
      this.attempt = 0; this.lastMsg = Date.now();
      ws.send(JSON.stringify({ method: 'subscribeNewToken' }));
      ws.send(JSON.stringify({ method: 'subscribeMigration' }));
    });
    ws.on('message', (d) => {
      this.lastMsg = Date.now();
      let raw: any; try { raw = JSON.parse(d.toString()); } catch { return; }
      const k = classify(raw);
      if (!k) return;
      const schema = k === 'new' ? NewTokenEv : MigrationEv;
      const r = schema.safeParse(raw);
      if (this.checked[k] < (this.o.schemaCheckN ?? 50)) {
        this.checked[k]++;
        if (!r.success && !this.schemaBroken) { this.schemaBroken = true; this.o.onAlert('error', `PumpPortal ${k} schema changed: ${r.error.issues[0]?.message}. Switch to logsSubscribe fallback.`); }
      }
      if (!r.success) return;
      this.minuteBuf.push(Date.now());
      this.o.onEvent(k === 'new' ? { kind: 'new', ts: Date.now(), ev: r.data as any } : { kind: 'migrate', ts: Date.now(), ev: r.data as any });
    });
    const retry = () => {
      if (this.stopped) return;
      const b = this.o.backoffMs ?? [1000, 2000, 5000, 15000, 30000];
      setTimeout(() => this.connect(), b[Math.min(this.attempt++, b.length - 1)]);
    };
    ws.on('close', retry);
    ws.on('error', (e) => { this.o.onAlert('warn', `feed error: ${e.message}`); });
  }
}
