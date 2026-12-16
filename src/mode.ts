import fs from 'node:fs';
import path from 'node:path';

/**
 * Bot mode, switchable while the bot runs:
 *   analytic  our own market-data strategy (momentum: trending-coin scoring, fast dump tape) opens positions.
 *   copy      copy the roster wallets' buys into the main book.
 * Only NEW entries are switched. Open positions keep being managed and sold in both modes (exits, stops,
 * mirrored sells), and the perps and cluster books are unaffected.
 *
 * The mode lives in a one-word file (`data/mode.txt`) so the Slack command (/mode1), `npm run mode` and the
 * running bot all see the same value; the bot re-reads the file every couple of seconds.
 */
export type BotMode = 'analytic' | 'copy';
export const MODES: BotMode[] = ['analytic', 'copy'];

export const parseMode = (s: string | undefined | null): BotMode | null => {
  const v = (s ?? '').trim().toLowerCase();
  if (v === 'analytic' || v === 'analytics' || v === 'analysis') return 'analytic';
  if (v === 'copy' || v === 'copytrading' || v === 'copy-trading') return 'copy';
  return null;
};

export const MODE_FILE = path.join('data', 'mode.txt');

export class ModeSwitch {
  private cached: BotMode;
  private mtime = -1;
  private timer: NodeJS.Timeout | null = null;
  /** Called when the file changes the mode (from Slack, the CLI, or by hand). */
  onChange: (mode: BotMode, previous: BotMode) => void = () => {};

  constructor(
    /** Mode when no file exists yet (from the config: copyTrading true = copy). */
    fallback: BotMode,
    private file = MODE_FILE,
  ) {
    this.cached = this.read() ?? fallback;
  }

  private read(): BotMode | null {
    try {
      const m = fs.statSync(this.file).mtimeMs;
      if (m === this.mtime) return this.cached;
      this.mtime = m;
      return parseMode(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return null;
    }
  }

  get(): BotMode {
    return this.cached;
  }

  /** Re-read the file; fires onChange if it changed the mode. */
  refresh() {
    const next = this.read() ?? this.cached;
    if (next !== this.cached) {
      const prev = this.cached;
      this.cached = next;
      this.onChange(next, prev);
    }
  }

  /** Write the mode (takes effect at once here, and in a running bot within a few seconds). Returns the old mode. */
  set(mode: BotMode): BotMode {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, mode + '\n');
    this.mtime = fs.statSync(this.file).mtimeMs;
    const prev = this.cached;
    this.cached = mode;
    return prev;
  }

  watch(everyMs = 2000) {
    this.timer = setInterval(() => this.refresh(), everyMs);
    this.timer.unref();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }
}
