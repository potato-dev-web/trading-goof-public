import { App } from '@slack/bolt';

export interface BotControl {
  paused: boolean;
  status(): string; positions(): string; pnl(range: 'today' | '7d'): string; latency(): string; config(): string;
  presets(): string; applyPreset(id: string): string; risk(mint: string): string; riskModel(on: boolean): string;
}

/** Slash command /bot ... via Socket Mode. Only SLACK_ADMIN_IDS may pause/resume/apply. */
export async function startCommands(botToken: string, appToken: string, admins: string[], ctl: BotControl, log: (s: string) => void) {
  if (!botToken || !appToken) { log('Slack commands disabled (SLACK_BOT_TOKEN / SLACK_APP_TOKEN missing)'); return null; }
  const app = new App({ token: botToken, appToken, socketMode: true });
  app.command('/bot', async ({ command, ack, respond }) => {
    await ack();
    const [cmd, arg, arg2] = command.text.trim().split(/\s+/);
    const admin = admins.includes(command.user_id);
    let text: string;
    switch (cmd) {
      case 'status': text = ctl.status(); break;
      case 'positions': text = ctl.positions(); break;
      case 'pnl': text = ctl.pnl(arg === '7d' ? '7d' : 'today'); break;
      case 'latency': text = ctl.latency(); break;
      case 'config': text = ctl.config(); break;
      case 'presets': text = arg === 'apply' ? (admin ? (arg2 ? ctl.applyPreset(arg2) : 'usage: /bot presets apply <id>') : 'admins only') : ctl.presets(); break;
      case 'risk': text = arg ? ctl.risk(arg) : 'usage: /bot risk <mint>'; break;
      case 'riskmodel': text = admin ? ctl.riskModel(arg === 'on') : 'admins only'; break;
      case 'pause': text = admin ? (ctl.paused = true, 'paused: no new entries (exits keep running)') : 'admins only'; break;
      case 'resume': text = admin ? (ctl.paused = false, 'resumed') : 'admins only'; break;
      default: text = 'commands: status | pause | resume | positions | pnl today|7d | latency | config | presets | presets apply <id> | risk <mint> | riskmodel on|off';
    }
    await respond({ response_type: 'ephemeral', text });
  });
  await app.start();
  log('Slack commands connected');
  return app;
}
