# trading-goof plan

Solana copy-trade bot. Watches target wallets via Helius, copies their swaps with user-defined sizing and limits, executes through GMGN. No confirmation before trades, so limits and safety checks are mandatory.

## Status

Done:
- Project setup (TypeScript, Node 24, SQLite via `node:sqlite`), `config.yaml` / `.env` templates.
- Helius websocket watcher, DEX-agnostic swap parser (verified on real pump.fun transactions).
- Sizing: fixed SOL, percent of target, percent of balance. Per-wallet overrides.
- Limits: per trade, per token, per day, open positions, daily loss breaker, min target buy, liquidity, market cap, blocklist/allowlist, mint/freeze authority.
- Sell mirroring (same fraction as the target, only from the wallet that opened the position).
- Dry-run paper executor, position and PnL tracking, `npm run report`.
- `STOP` file kill switch.
- Slack alerts via Incoming Webhook.

- Slack app GTBOT (A0CHBM55VR9) scaffolded in `Desktop\trading-goof-slack` (Bolt JS starter, runs locally). Not yet wired to the bot.
- Bot keypair generated with `npm run keygen` at `keys/bot-wallet.json` (unencrypted; back it up offline).
- GMGN agent skills installed in `.claude/skills/gmgn-*` (need `gmgn-cli` and an API key to run).
- Dry-run verified on mainnet with test wallets: detection lag 0.4-1.3 s, v1 transaction support, flood protection (queue cap 30, drop >20 s old).
- pump.fun bonding-curve liquidity / market cap read on-chain (`allowBondingCurve`, `minCurveLiquidityUsd`).
- Hold-time filter: skip wallets whose median buy-to-sell time is under `minTargetMedianHoldSec` (needs `minHoldSamples` round trips).
- Trade summary on every closed position: PnL in SOL, PLN (NBP rate) and %; history in `npm run report`.

Blocked:
- **No GMGN API key, and none is coming soon (owner decision, 2026-11-16).** GMGN requires at least 100 USD in the account to issue a key, and the owner will not deposit that now. Consequences: do not plan work that needs `GMGN_API_KEY` (the GMGN discovery feeds `gmgn_smartmoney` / `gmgn_kol`, `gmgn-*` skills that call the API, GMGN swap execution). Discovery runs on pump.fun scouting only (the startup WARN "GMGN feeds need GMGN_API_KEY" is expected). Live trading through GMGN is therefore also blocked. When proposing wallet sources or an executor, look for options that work without GMGN and tell the owner about them; do not ask them to fund GMGN again.
- GMGN alternatives found by web search 2026-11-16 (NOT yet tested; verify free-tier terms, key requirements and fees on the provider's site before building anything):
  - Wallet discovery: MadeOnSol (KOL / smart-money wallet tracker, free tier reported as 200 calls/day with a key); WalletIntel (free, open source, per-wallet realized PnL / win rate, no leaderboard); Solana Tracker PnL leaderboard (paid, from about 50 EUR/month); Birdeye top-traders API (free-tier limits not confirmed); Vybe top traders (pay per use). Bitquery, Dune, Cielo not checked yet.
  - Execution without GMGN: Jupiter Swap API (free key-less endpoint is rate-limited and meant for testing; get a key from docs.jup.ag, hostname moved to api.jup.ag), PumpPortal Local API (`/api/trade-local`, self-custody: returns a transaction we sign and send; Lightning API charges 1% per trade and uses a custodial wallet). We already have our own bot keypair (`npm run keygen`), so a self-signed Jupiter or PumpPortal-Local executor would remove the GMGN dependency. It would need its own slippage, anti-MEV and Jito handling (sections B and D).
- Live trading: GmgnExecutor built (src/executor.ts, src/gmgn.ts, src/chain.ts, config.live.yaml), unit-tested with a fake GMGN; not yet run against the real API (needs API key + gmgn-cli).
- Real dry-run results: `config.yaml` still has unvetted test wallets; replace with wallets screened per section E.

## GMGN API findings (from the official GMGN skills)

- Auth: `GMGN_API_KEY` (sent as `X-APIKEY`) is bound to one wallet. Trade and order commands also need `GMGN_PRIVATE_KEY`, which signs the request locally (Ed25519, sent as `X-Signature`); the key itself is not transmitted.
- Execution: GMGN builds and submits the swap. Response has an `order_id`; poll until status is `confirmed` (or `failed` / `expired`). Amounts are in smallest units (lamports for SOL). Slippage is an integer percent; `--auto-slippage` exists.
- Anti-MEV is on by default for Solana.
- Built-in order types: limit orders, stop loss, take profit, trailing stop / trailing take profit. These may replace building TP/SL ourselves.
- `order quote` needs only the API key: use it for the sell-route honeypot check (C3) and price-impact check (B4).
- Token security data available: `renounced_mint`, `renounced_freeze_account`, `rug_ratio`, holder stats (top-10 rate, creator hold rate, bundler / sniper / fresh-wallet rates). `is_honeypot` is null by design on Solana; never treat null as a fail.
- IPv4 only: 401/403 with valid credentials can mean outbound IPv6. Check this on the Oracle VPS.
- Open questions to confirm from the API docs once the key arrives:
  1. Does the bot ever see an unsigned transaction? If GMGN builds and sends server-side, D1 (verify transaction before signing) becomes "verify the request parameters and check the confirmed transaction after the fact".
  2. Can our executor call the HTTP API directly from Node instead of shelling out to `gmgn-cli`? Preferred: fewer moving parts and no plaintext key file.
  3. Rate limits and plan tiers.

## Order of work

1. Run the dry-run with real target wallets; review results with `npm run report`.
2. Add honeypot and rug filters (section C). They improve dry-run results with no money at risk.
3. Create the bot wallet (section A).
4. Build the GMGN executor with transaction verification (D1) and anti-MEV (section B).
5. First live trade with 0.01 SOL.
6. Harden the Oracle Cloud VPS and deploy (D3 to D6).

## A. Bot wallet

1. Generate a fresh keypair locally with a script (`Keypair.generate()`). The private key is written straight to a file and never printed; only the public address is shown. Done: `npm run keygen`, `keys/bot-wallet.json`. Bind this wallet (not a main wallet) to the GMGN API key.
2. Fund it only with small amounts. Never import a main wallet.
3. Encrypt the key file at rest with a password. The bot decrypts it at start (password prompt locally, environment variable on the VPS). The plain key lives only in memory.
4. Auto-sweep profits above a threshold to a cold wallet (hardware wallet ideally), e.g. keep 2 SOL, send the rest out.
5. Keep an offline backup of the encrypted key file.

## B. Anti-sandwich / MEV

1. Jito DontFront: add a read-only account whose address starts with `jitodontfront` to the swap instruction and submit through the Jito block engine, so no bundle can place a transaction ahead of ours. Not a guarantee, per Jito.
2. Use GMGN's anti-MEV submission in live mode; confirm its exact behavior from GMGN docs once the API key arrives.
3. Tight slippage: per-trade maximum plus a dynamic cap based on pool liquidity. Lower the 15% default before going live.
4. Max price impact check on the quote before sending.
5. Stale-price guard: skip a buy if the current price is more than X% above the target's fill (protects against copy-trader bait, where a wallet buys, copy bots pile in, and it dumps on them).
6. Latency cap: skip if our trade would land more than N ms / slots after the target's.

## C. Honeypot and rug filters (pre-buy)

1. Mint and freeze authority checks (built).
2. Token-2022 extensions: reject `transferHook`, `permanentDelegate`, `pausable`, `nonTransferable`, and high `transferFeeConfig`.
3. Sell simulation: require a valid sell route/quote for the token before buying; no route or a large fee means skip.
4. Holder concentration: top-10 share, dev wallet share, bundled/sniper share at launch.
5. Liquidity: LP burned or locked, minimum liquidity (built).
6. External risk score (RugCheck or GMGN token security) as a secondary signal, not the only gate.

## D. Bot and VPS security

1. Verify every transaction. If GMGN hands back an unsigned transaction: decode it, allow only known programs (DEX routers, token programs, compute budget, Jito tip), reject `approve`, `setAuthority`, or SOL transfers to unknown addresses, then simulate before signing. If GMGN builds and submits server-side (see open question 1): validate every request parameter (wallet, mint, amount, slippage) before signing the request, then fetch the confirmed transaction and alert on anything unexpected (wrong mint, more SOL spent than requested).
7. `gmgn-cli` caveats, if used at all: it stores `GMGN_PRIVATE_KEY` in plain text in `~/.config/gmgn/.env`, and it also loads any `.env` in its working directory, so never run it from the bot folder. Pin its version. Prefer calling the HTTP API from the bot with the encrypted key (A3).
2. Supply chain: pinned versions, committed `package-lock.json`, `npm ci`, `npm audit`, minimal dependencies. (Reference: `@solana/web3.js` 1.95.6 and 1.95.7 were compromised in December 2024 to steal private keys; this project uses 1.99.x.)
3. Oracle VPS: SSH key login only, password and root login disabled, only SSH inbound (Oracle security list and `ufw`), `fail2ban`, automatic security updates.
4. Run the bot as a non-root user under `systemd` with auto-restart. `chmod 600` on `.env` and the key file.
5. Secrets never in git, logs, or Slack messages. The Slack webhook URL and Helius key count as secrets.
6. Monitoring: heartbeat alert if the bot goes silent, alert on any balance change the bot did not cause, existing daily loss breaker and `STOP` kill switch.

## E. Wallet selection (which wallets to copy)

Goal: copy traders with a real, current, copyable edge, not one lucky (or self-rugged) 1000x.

Screen before adding a wallet (GMGN `gmgn-wallet-score` / `gmgn-wallet-analysis` cover most of this once the API key arrives; otherwise compute from Helius history):

1. Record is real
   - At least 30 closed trades on at least 10 different tokens in the last 30 days.
   - Still profitable after removing the best 1-2 trades (kills the single-outlier case).
   - Profit factor (gross wins / gross losses) above 1.5; judge by median trade, not average.
   - Exclude tokens the wallet created, funded the creator of, or bought in the creation block / a bundled launch. That is rug income, not trading skill.
   - Profitable in at least 3 of the last 4 weeks.
2. Edge still works now
   - Last 7 days also positive.
   - Cuts losers: no single loss wiping out many wins.
3. Copyable by us
   - Not a first-block sniper.
   - Median hold time above ~2 minutes (enforced live by `minTargetMedianHoldSec`).
   - Still profitable in a backtest with our delay (entry N seconds later) plus slippage and fees.
   - Typical buy size small relative to liquidity (a whale's own buy pumps the price we copy at).
4. Real trader, not a machine
   - Roughly 5-200 trades per day. Thousands per hour = bot/relayer.
   - No wash trading, fresh-wallet or linked-cluster flags.
5. Ongoing (live)
   - Score each wallet by our own copied results (includes our real delay).
   - Auto-pause a wallet when its 7-day copied PnL turns negative or after N losses in a row.

Process: GMGN screen, then 1-2 days dry-run per wallet, then small live size, then auto-pause rules.

## F. Improvements found in review (prioritized)

P1, before any live money (DONE 2026-11-13: all five built and tested; see `src/monitor.ts`, `src/pricing.ts`, `walletChanges` in `src/parser.ts`):
1. Stuck-position exits. Today we only sell when the target sells SOL-for-token. We bag-hold forever if the target exits another way (sells to USDC, swaps token-to-token, transfers tokens to another wallet), or if the bot was offline when the target sold. Add: detect target token balance dropping without a SOL swap and exit; on startup reconcile every open position against the target's current balance; max hold time; own stop-loss / take-profit as a safety net.
2. Stale-price guard (B5) with real prices. Read the current curve / pool price when our copy is processed; skip if already more than X% above the target's fill.
3. Realistic paper fills. Paper buys fill at the target's price, which is optimistic. Use the current curve price plus our own price impact (constant-product math on curve reserves), so dry-run results predict live results.
4. Token account rent distortion. A target buy that creates a token account includes ~0.00204 SOL rent; a full sell that closes the account gets it back. On 0.05-0.1 SOL trades that skews price and size by 2-4%. Subtract rent when the account was created or closed.
5. Fees in paper results: our priority fee, Jito tip, GMGN fee per trade, as config values.

P2 (DONE 2026-11-13: 6-8 built and tested; 9 partly: parallel fetching done, enhanced websockets / gRPC not yet):
6. Unrealized PnL: value open positions at current price in `npm run report`, status, and the daily-loss breaker (today it counts realized losses only).
7. Websocket health: alert if no events arrive for X minutes or the subscription drops; heartbeat to Slack (D6).
8. Per-wallet copied PnL and auto-pause (E5).
9. Latency: one global queue means a slow token check delays every other wallet. Process wallets in parallel with per-token locking; consider Helius enhanced websockets / gRPC to get the transaction in the event and skip the extra fetch.

P3 (DONE 2026-11-13: `history.keepDays` pruning, `history.backfillTransactions` startup backfill in `src/backfill.ts`):
10. Prune `processed` and `target_swaps` tables (keep e.g. 30 days).
11. Backfill target history from Helius on startup so the hold filter works immediately for new wallets.

## G. Hardening (DONE 2026-11-13)

- Test suite: `npm test`, 37 tests across parser, risk, trade flows, safety exits and failure scenarios.
- Fixed: DexScreener pairs where our token is the quote token were used for its price and market cap.
- Fail closed: risk-check errors and missing live prices reject the buy (`requireLivePrice`).
- Mirrored sells fall back to the target's price if the price feed errors; own exits retry with backoff and alert after 3 failures.
- Kill switch levels: `STOP` (no buys, exits still run) and `STOP_ALL` (nothing).
- Disabled wallets still get sells mirrored, so positions are never stranded.
- Config cross-field validation; Slack queue bounded during outages; monitor ticks never overlap; process-level error handlers (async errors logged, crashes exit 1 for systemd restart).

## H. Fixes from 2026-11-15 review

Mechanics only; no strategy thresholds were changed. Each step has its own tests (see `test/`).

1. DONE 2026-11-15: re-entry cooldown stored in the database (`cooldowns` table), starts at the close, longer after a loss; `limits.reentryCooldownMinutes` / `reentryCooldownLossMinutes`. Test: `test/cooldown.test.ts`.
2. DONE 2026-11-15: stop-losses measured on price vs the recorded entry price (`positions.entry_price_sol`), not on net-of-fees value; take-profit unchanged. Test: `test/stops.test.ts`.
3. DONE 2026-11-15: momentum fast tape also applies a plain stop and a liquidity-pull exit (`strategy.momentum.dump.liquidityDropPct`). Test: `test/momentum.test.ts`.
4. DONE 2026-11-15: mirrored partial sells below `limits.minSellSol` are postponed and merged (never dust). Test: `test/dust.test.ts`.
5. DONE 2026-11-15: no automatic path resets the daily loss counter (there never was one in `src/`); manual reset only via `npm run mode -- --reset-daily-loss --book ... --yes` (warns and posts to Slack); hard cap at twice `maxDailyLossSol` realized since midnight UTC ignores resets. Test: `test/dailyloss.test.ts`.
6. DONE 2026-11-15: `limits.maxFixedCostPercent` (default 0 = off); round-trip cost logged per book at startup. Test: `test/fixedcost.test.ts`.
7. DONE 2026-11-15: `target_swaps` keeps price and token amount; `npm run replay` ranks wallets offline with our delay and costs (`src/replay.ts`). Test: `test/replay.test.ts`. Only swaps recorded from now on have prices.

Still open (owner decisions and unbuilt protection): see the final report of this review, and section C items 3 and 4 (sell-route check, holder concentration).

## Later ideas

- Two-way Slack control (`/pause`, `/status`, `/positions`, `/sellall`) via the Slack app.
- TP/SL and trailing stop independent of the target (check GMGN's built-in strategy orders first).
- Wallet scoring with auto-pause of underperforming targets.
- Consensus mode (buy only when 2+ tracked wallets buy the same token).
- Daily PnL report.

- Strategies (paper): cluster buy, trend score gate/exit, SOL perps long/short trend book with backtest. Judge each on paper results after fees before any live use.
