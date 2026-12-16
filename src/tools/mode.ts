// Show or switch the bot mode while it runs.
//   npm run mode              show the current mode
//   npm run mode -- copy      copy the roster wallets' buys
//   npm run mode -- analytic  our own market-data strategy (momentum)
// A running bot picks the change up within a few seconds; no restart needed.
//
// The one deliberate way to reset the daily loss counter (nothing in the bot does it by itself):
//   npm run mode -- --reset-daily-loss --book main|cluster|momentum --yes [--config file]
// Without --yes it only shows what would happen. It logs a warning and posts to Slack. The hard daily loss
// cap in the risk engine (twice maxDailyLossSol since midnight UTC) ignores the reset.
import fs from 'node:fs';
import { MODE_FILE, MODES, parseMode } from '../mode.js';

const args = process.argv.slice(2);

if (args.includes('--reset-daily-loss')) {
  await resetDailyLoss(args);
  process.exit(process.exitCode ?? 0);
}

const arg = args[0];
if (!arg) {
  const cur = fs.existsSync(MODE_FILE) ? parseMode(fs.readFileSync(MODE_FILE, 'utf8')) : null;
  console.log(`mode: ${cur ?? 'not set (the bot uses its config default: analytic unless copyTrading is true)'}`);
  process.exit(0);
}
const mode = parseMode(arg);
if (!mode) {
  console.error(`Unknown mode "${arg}". Use one of: ${MODES.join(', ')}`);
  process.exit(1);
}
fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(MODE_FILE, mode + '\n');
console.log(`mode set to ${mode}. A running bot switches within a few seconds.`);

async function resetDailyLoss(a: string[]) {
  const opt = (name: string) => {
    const i = a.indexOf(name);
    return i >= 0 ? a[i + 1] : undefined;
  };
  const book = opt('--book');
  if (book !== 'main' && book !== 'cluster' && book !== 'momentum') {
    console.error('Say which book: --book main|cluster|momentum (there is no default on purpose).');
    process.exit(1);
  }
  // Loaded only here, so plain `npm run mode` never touches the environment file.
  await import('dotenv/config');
  const { loadConfig } = await import('../config.js');
  const { Store } = await import('../store.js');
  const { Notifier } = await import('../notifier.js');
  const { log } = await import('../logger.js');

  const cfg = loadConfig(opt('--config') ?? 'config.yaml');
  const file =
    book === 'main' ? (cfg.mode === 'live' ? cfg.live.dbFile : 'data/bot.db')
    : book === 'cluster' ? cfg.strategy.cluster.dbFile
    : cfg.strategy.momentum.dbFile;
  if (!fs.existsSync(file)) {
    console.error(`No database at ${file}.`);
    process.exit(1);
  }
  const store = new Store(file, cfg.dryRun.startingBalanceSol);
  const realized = store.realizedPnlToday();
  const limit = book === 'momentum' ? cfg.strategy.momentum.maxDailyLossSol : cfg.limits.maxDailyLossSol;
  if (!a.includes('--yes')) {
    console.log(
      `${book} book (${file}): realized today ${realized.toFixed(4)} SOL, daily loss limit ${limit} SOL, ` +
        `hard cap (ignores resets) ${-2 * limit} SOL.\nThis would restart the daily spend and loss counters from now. Add --yes to do it.`,
    );
    store.close();
    process.exitCode = 1;
    return;
  }
  const { realizedToday } = store.resetDailyCounters();
  store.close();
  const msg = `[${book}] daily loss counter reset by hand at ${new Date().toISOString()}, realized today was ${realizedToday.toFixed(4)} SOL`;
  log.warn(msg);
  const notifier = new Notifier(process.env.SLACK_WEBHOOK_URL?.trim() || undefined);
  notifier.send(`:warning: ${msg}`);
  await notifier.flush();
  console.log(`done. The hard cap still stops buys at ${-2 * limit} SOL realized since midnight UTC.`);
}
