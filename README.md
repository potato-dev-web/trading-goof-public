# trading-goof

Solana copy-trade bot. Watches target wallets through Helius, decodes their SOL<->token swaps, applies your sizing, limits and safety checks, and copies the trade. Runs as dry-run (paper trading) or live through Jupiter (free) or GMGN (see "Going live"). See `PLAN.md` for status and roadmap.

## Setup

1. `npm install`
2. Copy `.env.example` to `.env` and set `HELIUS_API_KEY` (free key at https://dashboard.helius.dev).
3. Copy `config.example.yaml` to `config.yaml` and add target wallet addresses. Every setting is commented there.
4. `npm test`, then `npm start`

To run 24/7 on a free Oracle Cloud VM, follow `deploy/DEPLOY.md`.

## Commands

- `npm start` runs the bot (reads `config.yaml`, or pass another path: `npm start -- other.yaml`).
- `npm run report` (add `--session` for the current /start1-/stop1 session, `--live` for live trades) prints balance, realized and open PnL (open positions valued live), per-wallet copied results, closed trades with PnL in SOL/PLN/%, and recent trades.
- `npm test` runs the test suite (parser, risk checks, trade flows, safety exits, failure scenarios).
- `npm run typecheck` runs the TypeScript compiler on source and tests.
- `npm run parse` decodes recent pump.fun transactions to check the swap parser; `npm run parse -- <signature> <wallet>` decodes one.
- `npm run curve -- <mint>` shows what the risk check sees for a token (curve state, liquidity, market cap).
- `npm run active-wallets` lists recent pump.fun swappers with their activity rate (for picking TEST wallets only).
- `npm run replay` (read-only) replays every recorded target wallet with our delay (`--drift`, default 5%), size (`--size`, default `limits.maxSolPerTrade`) and the paper cost model, and ranks wallets by net SOL without their best trade. Needs 10+ closed round trips with prices per wallet; only swaps recorded since the price column was added have prices.
- `npm run mode -- --reset-daily-loss --book main|cluster|momentum --yes` is the only way to reset the daily loss counter (see "Daily loss limit and its hard cap").
- `npm run keygen` creates a new bot wallet keypair in `keys/` (never printed).

## Going live (Jupiter, free)

`live.executor: jupiter` (the default) uses the free Jupiter Swap API v2 (`/order` + `/execute`, no key needed; `JUPITER_API_KEY` optional for a higher rate limit). Jupiter fee: about 0.1% per swap, 0.5% for tokens under 24 h old. The bot signs each swap itself, so it needs a wallet key: **use a new burner wallet holding only the trading budget.**

1. Make a NEW wallet in Phantom or Solflare (not your main one). Send it only the budget.
2. In `.env`: `WALLET_PRIVATE_KEY=...` (Phantom: Settings > Manage accounts > the wallet > Show private key). Type it in yourself; never paste it anywhere else.
3. `config.live.yaml`: `live.walletAddress` = that burner's address (the bot refuses to start if it doesn't match the key), plus the wallets to copy.
4. `npm start -- config.live.yaml`.

Before signing, the bot checks Jupiter's transaction: our wallet must be a signer, the tokens must match and it may not spend more than asked. One submit per trade, never retried; if `/execute` errors after sending, Slack says the swap may still land and nothing is recorded. Amounts come from the confirmed transaction on-chain.

## Going live (GMGN, paid plan)

Set `live.executor: gmgn`.

Real trades go through GMGN: GMGN builds, signs and sends the swap (anti-MEV) for the GMGN wallet your API key is bound to. Your funds stay in that wallet; the bot never holds a wallet private key.

1. `npm install --save-exact gmgn-cli@1.7.2` (the bot calls it to sign API requests).
2. Generate an Ed25519 key pair (`openssl genpkey -algorithm ed25519 -out gmgn.pem` and `openssl pkey -in gmgn.pem -pubout`). At https://gmgn.ai/ai create an API key with the **public** key, bind it to your GMGN wallet, enable trading and whitelist your IP (`curl -4 ip.me`). Swaps need a paid plan: the free plan's rate limit is smaller than one swap's weight.
3. In `.env`: `GMGN_API_KEY=...` and `GMGN_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"` (the PEM private key, one line with `\n`).
4. Edit `config.live.yaml`: your GMGN wallet address and the wallets to copy. Limits there are sized for ~80 PLN.
5. `npm start -- config.live.yaml`. It checks the wallet balance on start and refuses to run if it's too low.
6. `npm run report -- --live` shows live trades (stored in `data/live.db`, never mixed with paper trades).

Live behavior: one submit per trade, never retried automatically. Order status is polled up to `live.confirmTimeoutSec`; failed, expired or timed-out orders alert in Slack, and a timeout says the order may still land. Amounts are read from the confirmed transaction on-chain (all fees included). Sells check the real on-chain token balance first. GMGN API requires IPv4.

## Cluster-buy strategy (paper only)

An own strategy that runs next to copying as a separate paper book: own balance (`dryRun.startingBalanceSol`), own positions, own database (`strategy.cluster.dbFile`). It buys a token when `minWallets` different wallets on the active roster buy it within `windowMinutes` (one signal per coin per 6 h). The same limits, token checks and fee model as copying apply. Exits: mirrors the sells of the wallet whose buy completed the cluster, plus stop-loss, take-profit and max hold. It never trades live (ignored in live mode) and needs discovery on.

Compare it with copying: `npm run report -- --cluster` vs `npm run report`; `/report1` and `/stop1` in Slack show both books; the status line shows the cluster balance. Slack trade messages from it are tagged `[cluster]`. Clusters need several active wallets, so expect few signals while the roster is small (`maxActiveWallets` is 6 in the paper config).

## Trend score (meme coins, paper)

`strategy.trend` scores a coin 0-100 from DexScreener (free, no key) and the chain: +20 price up over 5 min, +15 up over 1 h, +20 buys at least 55% of 5-min trades, +20 5-min volume at least 1.5x the hourly pace, +10 at least 30 trades in 5 min, +15 top-10 wallets (pools and the pump.fun curve excluded) hold 30% or less. Hard no: already up more than `maxPumpM5Pct` in 5 min, down more than `maxDumpH1Pct` in 1 h, top-10 wallets above `maxTop10Pct`, or no market data. With `gateCluster` the cluster book buys only at `minScore`+ (`gateCopy` does the same for copying), and an open position is sold when its score falls to `exitScore` or the coin starts dumping (checked every `checkExitSeconds`, not in its first 2 minutes).

## Momentum strategy (no wallets, paper only)

`strategy.momentum` trades on market numbers alone, with no target wallets, roster or scout. Every `pollSeconds` it reads GeckoTerminal's SOL trending pools (1 h, 6 h) and the busiest pools of the day (free, no key). A coin is bought when it passes every hard filter and scores `minScore`+ out of 100 on `confirmations` polls in a row.

- **Hard filters:** market cap between `minMarketCapUsd` and `maxMarketCapUsd`; liquidity at least `minLiquidityUsd` and `minLiquidityPctOfMc` % of market cap; older than `minAgeMinutes`; at least `minTradesM5` trades in 5 min and `minVolumeH1Usd` volume in 1 h; 1 h change between `minH1Pct` and `maxH1Pct` (trending, not vertical); 5 min change under `maxM5Pct` and not falling.
- **Score:** +30 price up over 5 min, 15 min and 6 h; +20 buys at least 58% of 5-min trades; +15 unique buyers at least 1.3x unique sellers; +25 5-min volume pace at least 1.6x the hourly average; +10 hourly volume 0.5-20x the liquidity.
- **Then the normal buy checks:** mint and freeze authority, live liquidity, a live price within `maxPriceDriftPercent` of the signal, `kill switch`, daily budget and loss limit.
- **Exits:** stop-loss `stopLossPercent`, a trailing stop (arms at +`trailActivatePct`, sells `trailPct` below the peak), a "momentum broke" exit (5 min price down `breakM5Pct` with sellers in control), max hold `maxHoldMinutes`.
- Own balance and database (`data/momentum.db`). `npm run report -- --momentum`, `/report1` and `/status1` show it; Slack messages say it is a signal, not a copy.

**Burst entries (`momentum.burst`).** A second, faster entry for fresh coins. Young pools (from GeckoTerminal's new-pools list and the other lists) go on a watch list and are re-read every poll in one request while they are `minAgeMinutes` to `maxAgeMinutes` old. A coin is bought when it has a surge of broad buying right now: at least `minTradesM5` trades and `minBuyersM5` different buyers in 5 min, buys at least `minBuyShare` of trades, price up between `minM5Pct` and `maxM5Pct` over 5 min and not fading over 15 min, and a score of `minScore`+ (buy share, buyers vs sellers, volume pace, activity). Burst positions are scalps: own size (`sizeSol`) and cap (`maxOpenPositions`), a tighter stop (`stopLossPercent`), a tighter trailing stop, and a short max hold (`maxHoldMinutes`). One burst entry per poll.

It is selective on purpose: many polls will find nothing. Loosen `minScore`, `minTradesM5` or the market-cap and liquidity bounds to trade more, and compare results with the other books before trusting it.

## Perps long/short (SOL, paper only)

`strategy.perps` trades SOL long or short on paper, like a perps market (Jupiter Perps, Drift). Meme coins have no perps, so shorts are only possible on big coins. On each closed candle (Binance public data): long when EMA `fastEma` > EMA `slowEma` and price > EMA `trendEma`, short when the opposite, flat otherwise. Collateral `collateralPct` of the balance at `leverage`; stop-loss `stopAtr` ATRs from entry; exits on stop, liquidation or when the trend fades or flips; after a stop the same side waits for the signal to reset. Costs: open and close fee, hourly borrow fee, slippage (estimates; verify). The balance is in USD (`startingUsd`), state in `stateFile`. STOP / STOP_ALL stop new positions; an open one is still managed.

`npm run perps-backtest -- 3000` runs the same rules on the last 3000 candles and compares with just holding SOL. One period proves little: try several lengths. Status, Slack (`[perps paper]`) and `/report1` show the perps book.

## Slack alerts

1. Create a Slack app at https://api.slack.com/apps ("From scratch"), pick your workspace.
2. Open "Incoming Webhooks", turn it on, click "Add New Webhook to Workspace", pick a channel.
3. Put the webhook URL in `.env` as `SLACK_WEBHOOK_URL`. Treat it like a password.
4. Tune what gets sent in the `notify` section of `config.yaml`.

Alerts also cover: websocket down/recovered, wallet auto-paused, position that can't be closed, unexpected errors.

## Slack commands

Type these in any Slack channel (the reply only you see; stop/start1 are also announced in the alerts channel):

- `/stop1`: no new buys (creates `STOP`). Sells and safety exits keep running.
- `/stop1 all`: nothing at all (creates `STOP_ALL`). Open positions are not managed.
- `/start1`: removes both, trading resumes.
- `/status1`: balance, open positions, PnL, kill switch state.
- `/report1`: report of the running session so far (or the last one).

**Sessions.** A session is the window between `/start1` and `/stop1`; the bot also opens one by itself when it starts with no kill switch on. `/stop1` closes the session and posts its report to the alerts channel: buys and sells with SOL in/out, realized PnL in SOL and PLN (all fees included), closed positions with win rate and best/worst trade, what is still open and what the total would be if sold now, PnL per copied wallet, and top skip/failure reasons. Sessions survive bot restarts. Creating a `STOP` file by hand does not close the session; only `/stop1` does. In the terminal: `npm run report -- --session`.

Setup (same Slack app as the alerts; uses Socket Mode, so no public URL or open port is needed):

1. In the app settings, "Socket Mode": turn it on. It asks for an app-level token: name it, scope `connections:write`, copy the `xapp-...` token into `.env` as `SLACK_APP_TOKEN`.
2. "Slash Commands": create `/stop1`, `/start1`, `/status1` and `/report1` (no request URL needed in Socket Mode). If a name is taken in your workspace, the bot can't use it; tell Claude to rename.
3. "Install App": reinstall to the workspace.
4. Your member ID: Slack profile, the `...` menu, "Copy member ID" (looks like `U012ABCDEF`). Put it in the config: `slack.allowedUserIds: ["U012ABCDEF"]`. Anyone else is refused; an empty list refuses everyone.
5. Restart the bot. The log says `slack commands connected`.

## Kill switches

Create an empty file in the project folder (or use the Slack commands); delete it to resume.

- `STOP`: no new buys. Mirrored sells and safety exits (stop-loss, max hold, ...) keep running so open positions can still close.
- `STOP_ALL`: nothing at all, not even exits.

## Fees in paper results

Paper fills, open-position values and `npm run report` all use one fee model (`dryRun` section of the config): pool fee (`curveFeePercent` on the pump.fun curve, `dexFeePercent` on DEX pools), GMGN `platformFeePercent` both ways, `feePerTradeSol` (priority fee + tip) and `networkFeeSol` per swap, `tokenAccountRentSol` on the first buy of each token (refunded on a full sell only if `rentRefundedOnClose: true`), extra `assumedSlippagePercent`, and our own price impact. Fee values are estimates: after the first live trades, set them to what the real transactions cost. Live results always use the real on-chain amounts.

## Wallet discovery and switching

With `discovery.enabled: true` the bot keeps a roster of wallets to copy (your config wallets plus wallets it finds) and switches them by fixed rules. Settings are in the `discovery` section of the config; the code is `src/roster.ts` and `src/scout.ts`.

**Finding wallets.** When fewer than `maxActiveWallets` are active (at most one scan per `scanCooldownMinutes`), the scout collects leads from `discovery.sources` in order: GMGN's smart-money feed (wallets GMGN tags as consistently profitable), GMGN's KOL feed (known traders), then recent pump.fun swappers (wallets seen more than 3 times in a few seconds are dropped as bots). GMGN feeds need only `GMGN_API_KEY` in `.env` (no signing key); without it the scout uses pump.fun alone. Leads are not approvals: a cheap bot check (transactions per hour) runs first, then up to `maxEvaluationsPerScan` full checks of each wallet on their own last `historyTransactions` transactions. A wallet is added only if it passes every `screen` rule:

- at least 8 finished round trips (buy then sell) on at least 5 different tokens
- trading now (a swap in the last 60 min), 1 to 60 swaps per hour, under 600 transactions per hour (no bots or relayers)
- median hold at least 120 s (so a copy can land in time)
- profitable in the sample, and still profitable without its single best trade (no one-lucky-coin wallets)
- profit factor at least 1.3, win rate at least 35%
- typical buy big enough to pass `minTargetBuySol`, and under 5 SOL (whales move the price)

Two adjustments make the screen honest: a buy still unsold after `staleOpenMinutes` counts as a trade with the rest written off (otherwise a wallet that sells winners and keeps rugs looks perfect), and with `applyCopyCosts` our estimated round-trip costs (fees, slippage, token-account rent, scaled to our trade size) come off every trade, so a thin edge fails. Both are in the `screen` section.

The best scores (profit factor plus the pessimistic win rate, weighted by how many trades back them) are added. Wallets that fail are skipped for `benchHours` so they aren't re-checked every scan. Most random wallets fail; it can take several scans to find one.

**Switching wallets out.** Every `checkEveryMinutes`, an active wallet is benched when:

1. our copies of it lost money (same rule as auto-pause): banned for `lossBanDays`
2. its median hold time dropped under 120 s: benched
3. it turned bot-busy (over 2x `maxSwapsPerHour` in the last hour): benched
4. no trades for `idleMinutes`, after at least `minActiveMinutes` on the roster: benched
5. roster full and no trades for `replaceQuietMinutes` (default 15): swapped for a scouted wallet that passed the screen AND traded within `replaceQuietMinutes`. If no such wallet is found it stays until rule 4.

Benched wallets rest `benchHours`; config wallets then come back by themselves (`manageConfigWallets: false` keeps them always on). A wallet we still hold a position from stays watched until the position closes, so its sells are still mirrored; only its new buys stop. Every change is posted to Slack and `/status1` lists who is being copied.

### Region lists (EU / NA / Asia)

Put a wallet in a region list with `region: eu` (or `na`, `asia`, or any name you define) in `wallets:`. `discovery.regions` gives the UTC hours each region is awake (defaults: EU 06-22, NA 13-05, Asia 00-14; edit freely, `end < start` wraps past midnight). Outside its window a wallet is benched as `off-hours (eu)` and its slot is filled by a wallet from an awake region or by the scout; when the window opens it comes back on its own. This works even with `manageConfigWallets: false`. Loss bans still win, and a wallet we hold a position from stays watched until that closes. A wallet with no `region` is always copied. Slack posts each sleep and wake-up, and `/status1` shows which regions are awake.

Don't guess a wallet's region: `npm run wallet-hours` (or `-- <address> ...`) reads its last 1000 transactions, prints activity by UTC hour and which region window holds most of it. It refuses to judge a wallet with under 48 hours of history.

**Live mode:** scouted wallets are off in live unless `discovery.allowInLive: true`. A wallet that looks good on its own history can still lose money for us (we buy later and pay fees), so let the rules run in dry-run first and check `npm run report` per wallet.

## Safety behavior

- Fails closed: a buy is skipped if any check errors or no live price is available (`requireLivePrice`).
- Exits: mirrored target sells, plus stop-loss, take-profit, max hold, and an exit when the target's balance drops without a SOL sale or is zero at reconcile (every 5 min and on startup).
- Failed exits retry with backoff (30 s up to 10 min) and alert after 3 failures.
- Wallets are auto-paused on poor copied results and skipped if their median hold time is too short.
- Config is validated at startup, including cross-field rules (e.g. min trade above max trade, wallet listed twice).

## Limits added in the 2026-11-15 review

All in the `limits` section of the config (see `config.example.yaml`).

- `reentryCooldownMinutes` / `reentryCooldownLossMinutes` (default 30 / 180): after a position closes, no new position in that token for this long (the longer one if it lost). Stored in the book's database, so it survives restarts; adding to a position that is still open is not blocked. The momentum book uses its `cooldownMinutes` (and twice that after a loss).
- `minSellSol` (default 0.005): when the target sells a small slice of a token we hold, and our share of it would return less than this (estimated, gross), the sale is postponed and merged with the target's next sells, so we don't pay the tx cost on dust. A partial sell that would leave less than this behind sells the whole position; a full target sell always sells everything; our own exits (stop-loss, max hold, ...) ignore the minimum. Postponed slices are kept in memory only: after a restart they wait for the target's next sell, the reconcile check, the stop-loss or max hold. 0 = off.
- `maxFixedCostPercent` (default 0 = off): skip a buy when its fixed round-trip costs (two tx fees, plus token-account rent unless it is refunded or the buy adds to an open position) are a larger share of its size than this. Fixed costs are about 0.003 SOL per round trip, so a 0.02 SOL buy starts about 15% down before any percent fee and the coin must rise about 20% to break even; the bot logs the round-trip cost of every book at startup (a warning above 8%). A value of 5 needs trades of roughly 0.06 SOL or more; the momentum book shares this setting, so its 0.02-0.03 SOL entries would be skipped.

### Daily loss limit and its hard cap

Nothing in the bot resets the daily counters by itself (startup, `/start1`, `/stop1` and mode switches leave them alone). The one deliberate way is `npm run mode -- --reset-daily-loss --book main|cluster|momentum --yes`: without `--yes` it only shows the numbers; with it, it logs a warning and posts `daily loss counter reset by hand at <time>, realized today was <x> SOL` to Slack. Behind that sits a hard cap that ignores resets: buys stop for the rest of the UTC day once realized PnL since midnight UTC is at or below `-2 x maxDailyLossSol` of that book.

### Stops and the fast tape

- Stop-losses (position monitor and the momentum burst stop) are measured on **price against the recorded entry price**, not on the net-of-fees value. The net value starts about 10% under the cost because of rent, tx cost and sell fees, so the old measure stopped positions out on a 4-5% price dip. Take-profit still uses net value. Positions opened before entry prices were recorded fall back to the old measure. A stop at N% therefore loses about N% plus roughly 10% of fixed costs at current trade sizes.
- The momentum fast tape (`strategy.momentum.dump`, one sample every `sampleSeconds`) also sells on a plain stop (`stopLossPercent`, or the burst stop for burst entries) and when pool liquidity falls `dump.liquidityDropPct` percent below its first reading (0 = off). DexScreener lags the chain by a few seconds, so this narrows the gap on a rug but cannot beat an instant one.

## Known limits

- Only SOL-quoted swaps are copied. Token<->token and USDC swaps are ignored (but trigger an exit if we hold the token).
- Sells are mirrored only from the wallet that opened the position.
- Paper fills model price impact on the curve exactly, on DEX pools approximately (reserves estimated from DexScreener liquidity).

## Modes: analytic and copy

The bot has two modes for opening NEW positions, switchable while it runs:

| Mode | Opens positions from |
|---|---|
| `analytic` (default unless `copyTrading: true`) | our own market-data strategy (momentum scoring of trending coins, fast dump tape) |
| `copy` | the roster wallets' buys, copied into the main book |

Open positions keep being managed and sold in both modes (stops, trails, mirrored sells). The perps and cluster books are not affected.

Switch with Slack `/model1` (copy) and `/model2` (analytic), or `/mode1` (show), `/mode1 analytic`, `/mode1 copy` (add `/mode1` as a slash command in the Slack app, like `/stop1`), or from a terminal: `npm run mode -- copy`. The choice is saved in `data/mode.txt` and survives restarts.
