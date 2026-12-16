import { loadConfig } from '../config.js';
import { backtest, fetchHistory } from '../perps.js';

// Backtest the perps trend strategy on past candles (Binance, no key needed).
// npm run perps-backtest -- [candles=3000] [config.yaml]
const total = Number(process.argv[2] ?? 3000);
const cfg = loadConfig(process.argv[3] ?? 'config.yaml');
const p = cfg.strategy.perps;

const candles = await fetchHistory(p.symbol, p.interval, total);
if (candles.length <= p.trendEma) {
  console.log(`Only ${candles.length} candles: not enough for a ${p.trendEma}-candle trend EMA.`);
  process.exit(1);
}
const day = (ts: number) => new Date(ts).toISOString().slice(0, 16).replace('T', ' ');
const r = backtest(candles, p);
console.log(
  `${p.symbol} ${p.interval}, ${candles.length} candles (${day(candles[0]!.openTime)} -> ${day(candles[candles.length - 1]!.closeTime)} UTC)\n` +
    `EMA ${p.fastEma}/${p.slowEma}, trend EMA ${p.trendEma}, stop ${p.stopAtr} ATR, ${p.leverage}x on ${p.collateralPct}% of balance\n` +
    `fees: open ${p.openFeePct}% + close ${p.closeFeePct}% + borrow ${p.borrowPctPerHour}%/h + slippage ${p.slippagePct}% each way\n`,
);
for (const t of r.trades.slice(-15)) {
  console.log(
    `${day(t.openedTs)}  ${t.side.padEnd(5)} ${t.entry.toFixed(2).padStart(9)} -> ${t.exit.toFixed(2).padStart(9)}  ` +
      `${(t.pnlUsd >= 0 ? '+' : '') + t.pnlUsd.toFixed(2)} USD  (${t.reason})`,
  );
}
if (r.trades.length > 15) console.log(`... ${r.trades.length - 15} earlier trades not shown`);
const ret = (r.endUsd / r.startUsd - 1) * 100;
console.log(
  `\ntrades ${r.trades.length}, win rate ${(r.winRate * 100).toFixed(0)}%, fees paid ${r.feesUsd.toFixed(2)} USD\n` +
    `result ${r.startUsd.toFixed(2)} -> ${r.endUsd.toFixed(2)} USD (${ret >= 0 ? '+' : ''}${ret.toFixed(1)}%), ` +
    `max drawdown ${r.maxDrawdownPct.toFixed(1)}%\n` +
    `just holding ${p.symbol.replace(/USDT$/, '')} over the same time: ${r.holdPct >= 0 ? '+' : ''}${r.holdPct.toFixed(1)}%\n` +
    `Past results don't predict future ones; one test period proves little. Try other lengths before trusting it.`,
);
