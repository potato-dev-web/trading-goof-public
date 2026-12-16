const ts = () => new Date().toISOString();

export const log = {
  info: (...args: unknown[]) => console.log(ts(), 'INFO ', ...args),
  warn: (...args: unknown[]) => console.warn(ts(), 'WARN ', ...args),
  error: (...args: unknown[]) => console.error(ts(), 'ERROR', ...args),
  trade: (...args: unknown[]) => console.log(ts(), 'TRADE', ...args),
  skip: (...args: unknown[]) => console.log(ts(), 'SKIP ', ...args),
};

export const short = (addr: string) => `${addr.slice(0, 4)}..${addr.slice(-4)}`;
export const sol = (n: number) => `${n.toFixed(4)} SOL`;
