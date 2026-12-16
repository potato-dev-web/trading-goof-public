# VERIFIED FACTS (checked 2026-12-10)

Status key: VERIFIED = read in an official source today. UNVERIFIED = not confirmed; config uses the pessimistic value and TODO_USER.md asks the user to confirm.

## A1. PumpPortal data API
Source: https://pumpportal.fun/data-api/real-time/ and https://pumpportal.fun/fees/ (2026-12-10)
- VERIFIED WebSocket: `wss://pumpportal.fun/api/data?api-key=<key>`. Subscribe by JSON message: `{method:"subscribeNewToken"}`, `{method:"subscribeMigration"}`, `{method:"subscribeTokenTrade", keys:[mints]}`, `{method:"subscribeAccountTrade", keys:[wallets]}`. Unsubscribe: `unsubscribeNewToken`, `unsubscribeTokenTrade`, `unsubscribeAccountTrade`.
- VERIFIED **DOCS DISAGREE WITH THE BUILD PROMPT.** Since 2026-05-01 trade data (`subscribeTokenTrade`, `subscribeAccountTrade`) needs a PumpPortal API key and a linked wallet funded with >= 0.02 SOL, and is metered: 0.01 SOL per 10,000 events. Only `subscribeNewToken` and `subscribeMigration` are free.
- VERIFIED One WebSocket connection only; send all subscribes on it. Many connections get a 1 h ban.
- UNVERIFIED event field names (slot / signature / virtual reserves / market cap). The bot validates the first 50 events per type with zod on every connect (Phase 0C) and logs what it sees.
- Decision: feed source for trades is pluggable (`feed.tradeSource`): `pumpportal` (needs key, costs SOL, user must opt in) or `onchain` (free: accountSubscribe on bonding curve of watched tokens). Default `onchain`.

## A2. pump.fun bonding curve
Source: https://github.com/pump-fun/pump-public-docs (docs/PUMP_PROGRAM_README.md, README.md)
- VERIFIED Program ID `6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P`. Global PDA `4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf`. Curve PDA seeds `["bonding-curve", mint]`.
- VERIFIED Initial virtual token reserves 1,073,000,000,000,000 (6 decimals), initial virtual SOL 30,000,000,000 lamports, initial real token reserves 793,100,000,000,000, total supply 1,000,000,000,000,000.
- VERIFIED Constant product on virtual reserves (Uniswap V2 style). Market cap (lamports) = virtualSol * supply / virtualToken.
- Bonding progress % = 100 * (1 - realTokenReserves / initialRealTokenReserves) (standard; curve completes when real tokens reach 0). UNVERIFIED against live account, checked in tests/fees.verify when RPC keys exist.
- VERIFIED Account `BondingCurve` is now 206 bytes, has `complete`, `creator`, `tax_exempt_creator`, `created_at_slot`. Block-0 tax (`Global::block0_tax_bps`, bytes 1096..1104) is 0 today and can be turned on after an announcement. Bot must read it live.

## A3. Curve fees
Source: docs/FEE_PROGRAM_README.md (pump-public-docs)
- VERIFIED Fees are DYNAMIC: protocol + creator fee bps come from the on-chain `FeeConfig` tiers keyed by market cap in lamports (`calculateFeeTier`). Global fallback: `fee_basis_points` 100 (older doc snapshot), `creator_fee_basis_points` separate.
- UNVERIFIED exact current tier table and the current total. Third-party summaries say about 1.25% (0.95 protocol + 0.30 creator) flat. Config uses pessimistic `curve.feeBpsTotal: 125` until the FeeConfig account is read and tested. Fees are taken on top of SOL input on buys and out of SOL output on sells (SDK behaviour; verify in fixtures).

## A4. Migration and pool fees
Source: docs/PUMP_SWAP_README.md
- VERIFIED Destination PumpSwap, program `pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA`. Canonical pool index 0. LP fee 20 bps + protocol fee 5 bps (GlobalConfig snapshot). Canonical pump pools also use FeeConfig market-cap tiers; creator fee applies on top.
- Migration fee `pool_migration_fee` 15,000,001 lamports (snapshot; paid by protocol side, not by traders).
- UNVERIFIED current tier values on the pool. Config uses pessimistic `pool.feeBpsTotal: 125`.

## A5. Solana costs
- Base fee 5,000 lamports per signature (Solana docs). Jito minimum tip 1,000 lamports (Jito docs). Both UNVERIFIED today (not re-read this session); paper config uses 0.001 SOL entry tip and 0.003 SOL panic tip from the build prompt, which is far above the minimum.

## Phase 0B
Fixture test against 8+ real transactions needs RPC keys (Shyft/Alchemy/Helius). Not done yet: see TODO_USER.md item 1-3. `tests/fees.verify.test.ts` is a skipped placeholder until then.

## Phase 0B result (2026-12-10) - PASSED
Real mainnet events decoded with the official IDLs (scripts/idl/*.json from pump-fun/pump-public-docs), attributed to the emitting program. Fixtures: tests/fixtures/events.json. Re-run: `node scripts/fetchEvents.mjs 60 && node scripts/makeFixtures.mjs`.
- VERIFIED curve BUY (29 of 29 real SOL trades, 8 kept as fixtures): fees 95 bps protocol + 30 bps creator = 125 bps, charged on top of the SOL entering the curve. tokens = net * vToken / (vSol + net).
- VERIFIED curve SELL (31 of 31): event sol_amount is the GROSS curve amount = tokens * vSol / (vToken + tokens); the 125 bps fee is taken out of it.
- VERIFIED PumpSwap pool (buy 151 of 152, sell 118 of 118): constant product where the quote side is pool_quote_reserves + virtual_quote_reserves (i128, can be large). Fees on the amount: lp + protocol + creator bps, same shape as the curve.
- VERIFIED on-chain FeeConfig (pump_fees program, read live): curve flat 95+30 = 125 bps (one tier). Canonical pump pool tiers by market cap: 125 bps below 420 SOL, falling to 30 bps at 98,240 SOL (25 tiers, in config.yaml). Non-canonical pools use other fees (seen: LP 25 + protocol 5, or creator 5..100 bps).
- ANOMALIES (not modelled): Mayhem-mode coins report zero fees and odd reserves (bot rejects Mayhem coins). multi_hop_swap legs report zero fee. 7 of 131 curve events showed 95+100 or 195+30 bps (cause unknown, 5%): paper may under-charge those.
- Events with sol_amount 0 (buy_exact_quote_in, sell) keep the amount in quote_amount: not covered by fixtures.
