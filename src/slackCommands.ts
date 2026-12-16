import fs from 'node:fs';
import { log } from './logger.js';

/**
 * Slack slash commands over Socket Mode: the bot opens an outgoing websocket to Slack, so no
 * public URL, port or firewall rule is needed. Needs an app-level token (SLACK_APP_TOKEN, starts
 * with `xapp-`, scope `connections:write`).
 *
 *   /stop1        create STOP: no new buys; mirrored sells and safety exits keep running
 *   /stop1 all    create STOP_ALL: nothing at all, not even exits
 *   /start1       remove STOP and STOP_ALL: trading resumes
 *   /status1      balance, positions, PnL, kill switch state
 *   /model1       switch to copy mode (copy the roster wallets' buys)
 *   /model2       switch to analytic mode (our own market-data strategy)
 *   /mode1        show the mode; `/mode1 analytic` or `/mode1 copy` switches it (new entries only)
 *
 * Only Slack user IDs in `slack.allowedUserIds` may run them. Empty list = nobody (fail closed).
 */

export interface CommandContext {
  allowedUserIds: string[];
  status: () => string;
  /** Posted to the alerts channel so everyone sees who stopped / started the bot. */
  announce: (text: string) => void;
  /** Folder holding the STOP files (the bot's working directory). */
  dir?: string;
  /** Called on /stop1: ends the trading session, returns its report (null = no session was running). */
  onStop?: (by: string) => string | null;
  /** Called on /start1: opens a session if none is running. Returns true if a new one started. */
  onStart?: (by: string) => boolean;
  /** /report1: the running (or last) session so far. */
  report?: () => string;
  /** /mode1: no argument = show the mode; otherwise switch to it. Returns the reply. */
  mode?: (arg: string, by: string) => string;
}

export function handleCommand(command: string, text: string, userId: string, userName: string, ctx: CommandContext): string {
  if (!ctx.allowedUserIds.includes(userId)) {
    log.warn(`slack: ${command} refused for ${userName} (${userId}), not in slack.allowedUserIds`);
    return `Not allowed. Add your Slack user ID \`${userId}\` to \`slack.allowedUserIds\` in the config.`;
  }
  const file = (name: string) => (ctx.dir ? `${ctx.dir}/${name}` : name);
  const arg = text.trim().toLowerCase();
  switch (command) {
    case '/stop1': {
      const hard = arg === 'all';
      fs.writeFileSync(file(hard ? 'STOP_ALL' : 'STOP'), `stopped from Slack by ${userName} at ${new Date().toISOString()}\n`);
      const what = hard
        ? 'STOP_ALL: no buys, no sells, no exits. Open positions are NOT managed.'
        : 'STOP: no new buys. Sells and safety exits keep running.';
      log.warn(`slack: ${userName} -> ${what}`);
      const report = ctx.onStop?.(userName) ?? null;
      ctx.announce(
        `:octagonal_sign: *${userName}* stopped the bot. ${what} Type \`/start1\` to resume.` + (report ? `\n\n${report}` : ''),
      );
      return `Stopped. ${what}` + (report ? ' Session report posted in the alerts channel.' : '');
    }
    case '/start1': {
      const removed = ['STOP', 'STOP_ALL'].filter((n) => {
        if (!fs.existsSync(file(n))) return false;
        fs.rmSync(file(n));
        return true;
      });
      const newSession = ctx.onStart?.(userName) ?? false;
      if (removed.length === 0 && !newSession) return 'Already running (no kill switch was on).';
      const what = removed.length ? `removed ${removed.join(' + ')}` : 'new session';
      log.warn(`slack: ${userName} started the bot (${what})`);
      ctx.announce(
        `:arrow_forward: *${userName}* started the bot (${what}). Trading resumes.` +
          (newSession ? ' New session: `/stop1` posts its report.' : ''),
      );
      return removed.length ? `Started. Removed ${removed.join(' + ')}.` : 'Started a new session.';
    }
    case '/status1':
      return ctx.status();
    case '/report1':
      return ctx.report?.() ?? 'No session report available.';
    case '/mode1':
      return ctx.mode?.(arg, userName) ?? 'Modes are not available.';
    case '/model1':
      return ctx.mode?.('copy', userName) ?? 'Modes are not available.';
    case '/model2':
      return ctx.mode?.('analytic', userName) ?? 'Modes are not available.';
    default:
      return `Unknown command ${command}. Use /stop1, /stop1 all, /start1, /status1, /report1, /model1 (copy), /model2 (analytic), /mode1.`;
  }
}

/** Turns one Socket Mode message into the ack to send back (null = nothing to send). */
export function handleEnvelope(raw: string, ctx: CommandContext): { envelope_id: string; payload?: unknown } | null {
  let msg: { type?: string; envelope_id?: string; payload?: Record<string, string> };
  try {
    msg = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!msg.envelope_id) return null;
  if (msg.type !== 'slash_commands' || !msg.payload) return { envelope_id: msg.envelope_id };
  const p = msg.payload;
  let text: string;
  try {
    text = handleCommand(p.command ?? '', p.text ?? '', p.user_id ?? '', p.user_name ?? p.user_id ?? '?', ctx);
  } catch (e) {
    text = `Command failed: ${e instanceof Error ? e.message : String(e)}`;
  }
  return { envelope_id: msg.envelope_id, payload: { response_type: 'ephemeral', text } };
}

export class SlackCommands {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retryMs = 2000;

  constructor(
    private appToken: string,
    private ctx: CommandContext,
  ) {}

  start() {
    void this.connect();
  }

  stop() {
    this.stopped = true;
    this.ws?.close();
  }

  private async connect() {
    if (this.stopped) return;
    try {
      const res = await fetch('https://slack.com/api/apps.connections.open', {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.appToken}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      const body = (await res.json()) as { ok: boolean; url?: string; error?: string };
      if (!body.ok || !body.url) throw new Error(body.error ?? `HTTP ${res.status}`);
      const ws = new WebSocket(body.url);
      this.ws = ws;
      ws.onopen = () => {
        this.retryMs = 2000;
        log.info('slack commands connected (/stop1, /start1, /status1, /report1, /model1, /model2, /mode1)');
      };
      ws.onmessage = (ev) => {
        const raw = typeof ev.data === 'string' ? ev.data : String(ev.data);
        if (raw.includes('"type":"disconnect"')) ws.close(); // Slack rotates connections; reconnect
        const ack = handleEnvelope(raw, this.ctx);
        if (ack) ws.send(JSON.stringify(ack));
      };
      ws.onclose = () => this.retry();
      ws.onerror = () => {}; // onclose follows
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log.error(`slack commands: connect failed: ${msg}`);
      if (msg === 'invalid_auth' || msg === 'not_allowed_token_type') {
        log.error('slack commands: check SLACK_APP_TOKEN (app-level token, xapp-..., scope connections:write). Giving up.');
        return;
      }
      this.retry();
    }
  }

  private retry() {
    if (this.stopped) return;
    const wait = this.retryMs;
    this.retryMs = Math.min(this.retryMs * 2, 60_000);
    setTimeout(() => void this.connect(), wait);
  }
}
