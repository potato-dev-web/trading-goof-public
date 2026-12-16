# Design: a hard maximum price on live buys (P4)

Written 2026-11-23. Status: proposal, nothing built.

## Problem

The drift filter (`limits.maxPriceDriftPercent`, live 6) checks a spot quote in `risk.checkBuy`
(`prices.quote(mint)` vs the target's fill price `swap.priceSol`). Then the Jupiter order runs with
`limits.slippagePercent` (code default 15; the live value was not read). The on-chain minimum output is
`outAmount * (1 - slippage)`, so a buy that passed the filter at +6% can legally fill around +25% above the
target. Seen since the change: G4hJ +20.9%, 8iDd +8.5%, Cz1b +7.7%. All-time, fills 6-10% above the target
lost -0.048 SOL (median -23%) and fills of 10% or more lost -0.026 SOL.

What is in the code today:
- `copier.handleBuy` calls `exec.buy(mint, solAmount, swap.priceSol)`. The live `JupiterExecutor.buy(mint, solAmount)`
  ignores the third argument, so the target's price never reaches the order.
- `JupiterExecutor.swap` gets `order.outAmount` (the tokens Jupiter quotes) before signing, and checks only the
  mints, the input amount and the signer.

## Proposal

New live setting `limits.maxFillDriftPercent` (for example 8: drift 6 plus 2 points of room). 0 or unset means
off, which keeps today's behaviour, and paper is not affected.

### 1. Check the order before signing (no extra calls)
In `JupiterExecutor.buy`, when a target price is given:

    quotedPrice = (amount SOL in) / (order.outAmount / 10^decimals)
    orderDrift  = quotedPrice / targetPrice - 1

If `orderDrift > maxFillDriftPercent`, do not sign. Throw `order price X% above target (max Y%), not sent`.
The copier records it as a failed buy: nothing is sent and nothing is spent. Log the order drift on every
buy as well (`timing exec BUY ... orderDrift +x.x%`), so the scoreboard can split "the price moved before
our order" from "it moved while our order landed".

Decimals: pump.fun and PumpSwap tokens use 6. To be safe, read the mint's decimals once per mint
(`getTokenSupply` or the mint account, cached), or have `/order` return them if the API offers that. One RPC
call per new mint at most.

### 2. Tighten slippage so the on-chain floor enforces the cap
The minimum output that keeps the worst fill at the cap:

    minOut     = solIn / (targetPrice * (1 + maxFill))
    slippage   = 1 - minOut / order.outAmount  =  1 - (1 + orderDrift) / (1 + maxFill)

The order's `slippageBps` has to be chosen before the order exists. Use the drift the risk check
already measured (pass it with the buy):

    slippageBps = clamp((1 - (1 + checkDrift) / (1 + maxFill)) * 10000, floor, configured slippage)

Examples with maxFill 8%: check drift 0% gives about 7.4% slippage, 3% gives 4.6%, and 6% gives 1.9%.
Use a floor of about 1% so ordinary noise does not fail every order. Step 1 then catches an order that
came back worse than the check said.

Option 2b, stricter: if step 1 finds that `orderDrift` leaves less room than the slippage that was sent,
ask for a second `/order` with the exact slippage. This adds about 70-300 ms per buy. Not recommended
at first, because speed costs money too.

### 3. Sells are unchanged
A sell must get out. Sells keep today's slippage and the fast retry (+5/+10/+15 points, capped at 30%).

## Trade-offs
- More buys fail with "Slippage tolerance exceeded". A failed buy costs only the network fee, about
  0.00001-0.0001 SOL, and nothing else. The data says these are the buys that lose (fills 6% or more above
  the target: 19 trades, -0.067 SOL, median -23%).
- Fewer trades per day. Fills of 0-3% above the target are the only band that made money (+0.071 SOL
  all-time), and the cap keeps them.
- The target's price is its own fill, which already includes its own price impact. For big target buys
  (2 SOL or more), our fill after its trade is often 5% or more above. Those trades are exactly the ones the
  cap will drop, and the data says they lose.

## Changes
- `config.ts`: `limits.maxFillDriftPercent` (default 0 = off), plus a warning in live mode when it is lower
  than `maxPriceDriftPercent`.
- `risk.ts`: return the measured drift with an OK buy (`{ ok, solAmount, driftPercent }`).
- `copier.ts`: pass the target price and the drift to `exec.buy`.
- `executor.ts`: extend the `buy` signature with an optional `{ targetPriceSol, checkDriftPercent }`; paper ignores it.
- `jupiter.ts`: compute slippageBps, check the order before signing, log the order drift, read decimals with a cache.
- Tests: an order above the cap is not signed; slippage math at 0/3/6% drift; off when 0; sells unchanged.
- Ship: the live VM's own index.ts is not touched. Files: config, risk, copier, executor, jupiter (+ types if needed),
  hash-compared with the VM first. The usual backup, smoke test and restart while flat.

## How to judge it
After 2-3 days (about 30 buys): count the buys refused by the cap and the failed orders, the average entry gap
(scoreboard; target 1.5% or less), and the PnL per trade against the week before. Undo: set the value to 0,
or roll back the files.
