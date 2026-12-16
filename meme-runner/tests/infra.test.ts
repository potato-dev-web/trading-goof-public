import { describe, it, expect } from 'vitest';
import { RpcPool, TtlCache } from '../src/rpc/pool.js';
import { TokenBucket } from '../src/rpc/limiter.js';
import { decodeCurve, toBase58, curveAddress } from '../src/feed/curveAccount.js';
import { classify } from '../src/feed/pumpportal.js';
import { Db } from '../src/state/db.js';

const bucket = () => new TokenBucket(1000);
const resp = (status: number, body: unknown) => ({ status, ok: status < 400, json: async () => body }) as any;

describe('rpc pool', () => {
  it('rotates on 429 and records stats', async () => {
    const hits: string[] = [];
    const f: any = async (url: string) => { hits.push(url); return url.includes('a') ? resp(429, {}) : resp(200, { result: 42 }); };
    const pool = new RpcPool([{ name: 'A', url: 'http://a', bucket: bucket() }, { name: 'B', url: 'http://b', bucket: bucket() }],
      { backoffMs: [1], fetchFn: f, sleep: async () => {} });
    expect(await pool.call('getSlot')).toBe(42);
    expect(pool.stats.A.r429).toBe(1);
    expect(hits).toEqual(['http://a', 'http://b']);
  });
  it('caches', async () => {
    let n = 0;
    const f: any = async () => { n++; return resp(200, { result: 1 }); };
    const pool = new RpcPool([{ name: 'A', url: 'http://a', bucket: bucket() }], { backoffMs: [1], fetchFn: f, sleep: async () => {} });
    await pool.call('x', [], { cacheKey: 'k', ttlMs: 0 }); await pool.call('x', [], { cacheKey: 'k', ttlMs: 0 });
    expect(n).toBe(1);
  });
  it('ttl expires', () => {
    let t = 0; const c = new TtlCache<number>(10, () => t);
    c.set('a', 1, 20_000); expect(c.get('a')).toBe(1); t = 21_000; expect(c.get('a')).toBeUndefined();
  });
  it('throws without providers', async () => {
    await expect(new RpcPool([], { backoffMs: [1] }).call('x')).rejects.toThrow(/no RPC/);
  });
});

describe('curve account', () => {
  it('decodes layout', () => {
    const b = Buffer.alloc(206);
    b.writeBigUInt64LE(1_000n, 8); b.writeBigUInt64LE(2_000n, 16); b.writeBigUInt64LE(3n, 24); b.writeBigUInt64LE(4n, 32); b.writeBigUInt64LE(5n, 40);
    b[48] = 1; b.fill(7, 49, 81);
    const s = decodeCurve(b)!;
    expect([s.vToken, s.vSol, s.realToken, s.realSol, s.supply, s.complete]).toEqual([1000n, 2000n, 3n, 4n, 5n, true]);
    expect(s.creator.length).toBeGreaterThan(30);
    expect(decodeCurve(Buffer.alloc(10))).toBeNull();
  });
  it('base58 known value', () => expect(toBase58(Uint8Array.from([0, 0, 1]))).toBe('112'));
  it('derives a curve address', () => expect(curveAddress('So11111111111111111111111111111111111111112').length).toBeGreaterThan(30));
});

describe('feed classify', () => {
  it('classifies', () => {
    expect(classify({ mint: 'x', txType: 'create' })).toBe('new');
    expect(classify({ mint: 'x', txType: 'migrate' })).toBe('migrate');
    expect(classify({ message: 'Successfully subscribed' })).toBeNull();
  });
});

describe('db', () => {
  it('stores tokens and events', () => {
    const db = new Db(':memory:');
    db.upsertToken('M', 'NEW', 1, { symbol: 'X' });
    db.upsertToken('M', 'WATCH', 2);
    db.addEvent({ mint: 'M', ts: 3, side: 'buy', sol: 1, tokens: 2, trader: 't' });
    db.decision('M', 3, 'reject', 'dev 9%');
    expect(db.count('tokens', "state='WATCH'")).toBe(1);
    expect(db.count('events')).toBe(1);
    expect(db.count('decisions')).toBe(1);
  });
});
