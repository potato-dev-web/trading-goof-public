# Known gaps (2026-12-10)
Closed: feed-lag measurement (poll gap + slot lag, plus blockTime sample each minute); fee math proven on real curve + pool trades; on-chain FeeConfig tiers in config; real vs zero-delay PnL stored and reported; exits fill at the worst price seen during the delay; open positions polled every 1 s; positions closed at last curve price on migration; open positions saved on shutdown.
Open:
- No wallet identity (curve polling only): sniper/bundle/blacklist/same-size filters and unique buyers are NOT evaluated (logged as notEvaluated). Fix: parse transactions of candidates.
- Post-migration (pool) trading not simulated: positions are closed at migration.
- Competition / front-running not modelled; land time and fail rate are config guesses (calibrate with a tiny live test later).
- Jito tip floor and base fee not re-read from docs this session.
- Anomalous curve fees (95+100, 195+30 bps on ~5% of events) not modelled.
- Smart-wallet miner, second-leg mode, weekly report, 04:00 fee-drift check, 7-day facts re-check, DB backup/size alert not built.

## Risk score / presets add-on (2026-12-10)
Built: risk score (hand weights, 7-day percentile pool, trained-model path off until `/bot riskmodel on`), Low/Medium/High presets, swing stop, fee-aware TP1, fee-covered break-even, 4 shadow strategies (`presets`, `baseline`, `medium_for_all`, `zero_delay`) on the same entries, replay engine (same `Engine` as live, tested equal), Sunday walk-forward optimizer + buffer test, `/bot presets|presets apply|risk|riskmodel`, per-strategy/bucket daily report.
Open / honest limits:
- Risk features that need wallet data are NOT measured yet (bundle, sniper, holders, holder-vs-mcap growth, smart wallets). They are dropped and the other weights re-scaled (listed by `/bot risk`). Risk is currently driven by top10, dev, liquidity/mcap, buys per min, buy/sell ratio, mean/median buy, age, volume. x_mentions: no X data, dropped.
- "Unique buyers per min" is a buys-per-min proxy (curve polling cannot see wallets).
- Candidates are only stored once their entry score crosses the threshold (not every coin that passed the kill filters). Labels (`dumped`) come from the stored price stream.
- Optimizer needs ~35 days of stored candidates and 50+ test trades per bucket before it can suggest anything. Until then it says `insufficient_data`.
- A failed entry order is no longer retried on the next score tick (one decision per coin, shared by all strategies).
- Shadow strategies post to Slack only for `presets`; the other three are in the daily/weekly reports.
- Panic exits (dev sold, top-5 dumped, liquidity drop) are NOT built: the exit code has them but the book never feeds those inputs. Crashes finish in 1-5 s, so a panic exit would fill like the stop. Protection = entry risk score + stop. (user agreed 2026-12-10)
