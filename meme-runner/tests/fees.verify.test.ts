import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { curveBuy, curveSell, poolReserves } from '../src/paper/curve.js';
import { poolFeeBps } from '../src/paper/fees.js';
import { parseConfig } from '../src/config/index.js';
// @ts-ignore plain ESM helper reading the official IDLs
import { loadIdl } from '../scripts/idl.mjs';

// Real mainnet events (scripts/fetchEvents.mjs + scripts/makeFixtures.mjs, 2026-12-10), decoded with the official IDL.
// Pass rule: every case within 0.5%.
const fx = JSON.parse(fs.readFileSync('tests/fixtures/events.json', 'utf8')) as Record<string, { sig: string; emitter: string; raw: string }[]>;
const P = loadIdl('scripts/idl/pump.json'), A = loadIdl('scripts/idl/pump_amm.json');
const dec = (k: string) => fx[k].map((e) => ({ sig: e.sig, d: (k.startsWith('curve') ? P : A).decode(Buffer.from(e.raw, 'base64')) as Record<string, bigint> & { _event: string } }));
const near = (a: bigint, b: bigint) => (b === 0n ? a === 0n : Math.abs(Number(a - b)) / Number(b) <= 0.005);
const cfg = parseConfig(fs.readFileSync('config.yaml', 'utf8'));

describe('curve (pump.fun) matches real trades', () => {
  it('has enough fixtures', () => { expect(fx.curveBuy.length).toBeGreaterThanOrEqual(5); expect(fx.curveSell.length).toBeGreaterThanOrEqual(5); });
  for (const { sig, d } of dec('curveBuy')) it(`buy ${sig.slice(0, 8)}`, () => {
    const bps = Number(d.fee_basis_points + d.creator_fee_basis_points);
    const before = { vSol: d.virtual_sol_reserves - d.sol_amount, vToken: d.virtual_token_reserves + d.token_amount };
    const r = curveBuy(before, d.sol_amount + d.fee + d.creator_fee, bps);
    expect(near(r.tokensOut, d.token_amount)).toBe(true);
    expect(near(r.fee, d.fee + d.creator_fee)).toBe(true);
    expect(bps).toBe(cfg.curve.feeBpsTotal);
  });
  for (const { sig, d } of dec('curveSell')) it(`sell ${sig.slice(0, 8)}`, () => {
    const bps = Number(d.fee_basis_points + d.creator_fee_basis_points);
    const before = { vSol: d.virtual_sol_reserves + d.sol_amount, vToken: d.virtual_token_reserves - d.token_amount };
    const r = curveSell(before, d.token_amount, bps);
    expect(near(r.solOut + r.fee, d.sol_amount)).toBe(true); // event sol_amount is the gross curve amount
    expect(near(r.fee, d.fee + d.creator_fee)).toBe(true);
  });
});

describe('PumpSwap pool matches real trades', () => {
  it('has enough fixtures', () => { expect(fx.poolBuy.length).toBeGreaterThanOrEqual(3); expect(fx.poolSell.length).toBeGreaterThanOrEqual(3); });
  for (const { sig, d } of dec('poolBuy')) it(`buy ${sig.slice(0, 8)}`, () => {
    const r0 = poolReserves(d.pool_base_token_reserves, d.pool_quote_token_reserves, d.virtual_quote_reserves);
    const out = curveBuy(r0, d.quote_amount_in_with_lp_fee + d.protocol_fee + d.coin_creator_fee, Number(d.protocol_fee_basis_points + d.coin_creator_fee_basis_points));
    expect(near(out.tokensOut, d.base_amount_out)).toBe(true);
  });
  for (const { sig, d } of dec('poolSell')) it(`sell ${sig.slice(0, 8)}`, () => {
    const r0 = poolReserves(d.pool_base_token_reserves, d.pool_quote_token_reserves, d.virtual_quote_reserves);
    const bps = Number(d.lp_fee_basis_points + d.protocol_fee_basis_points + d.coin_creator_fee_basis_points);
    const r = curveSell(r0, d.base_amount_in, bps);
    expect(near(r.solOut, d.user_quote_amount_out)).toBe(true);
  });
});

describe('fee tiers (on-chain FeeConfig)', () => {
  it('pool tier lookup', () => {
    const t = cfg.pool.tiers;
    expect(poolFeeBps(10, t, 125)).toBe(125);
    expect(poolFeeBps(420, t, 125)).toBe(120);
    expect(poolFeeBps(5000, t, 125)).toBe(100);
    expect(poolFeeBps(999999, t, 125)).toBe(30);
  });
  it('curve flat fee is 125', () => expect(cfg.curve.feeBpsTotal).toBe(125));
});
