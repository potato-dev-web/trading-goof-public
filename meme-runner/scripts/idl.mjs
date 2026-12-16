import fs from 'node:fs';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const b58 = (buf) => { let n = 0n; for (const b of buf) n = n * 256n + BigInt(b); let s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of buf) { if (b === 0) s = '1' + s; else break; } return s; };

export function loadIdl(file) {
  const idl = JSON.parse(fs.readFileSync(file, 'utf8'));
  const types = Object.fromEntries(idl.types.map((t) => [t.name, t]));
  const events = idl.events.map((e) => ({ name: e.name, disc: Buffer.from(e.discriminator) }));
  const read = (t, b, st) => {
    if (typeof t === 'string') {
      const o = st.o;
      switch (t) {
        case 'u8': st.o += 1; return b[o];
        case 'bool': st.o += 1; return b[o] === 1;
        case 'u16': st.o += 2; return b.readUInt16LE(o);
        case 'u32': st.o += 4; return b.readUInt32LE(o);
        case 'u64': st.o += 8; return b.readBigUInt64LE(o);
        case 'i64': st.o += 8; return b.readBigInt64LE(o);
        case 'u128': st.o += 16; return (b.readBigUInt64LE(o + 8) << 64n) | b.readBigUInt64LE(o);
        case 'i128': st.o += 16; { const v = (b.readBigUInt64LE(o + 8) << 64n) | b.readBigUInt64LE(o); return v >= 1n << 127n ? v - (1n << 128n) : v; }
        case 'pubkey': st.o += 32; return b58(b.subarray(o, o + 32));
        case 'string': { const n = b.readUInt32LE(o); st.o += 4 + n; return b.subarray(o + 4, o + 4 + n).toString(); }
        default: throw new Error('type ' + t);
      }
    }
    if (t.vec) { const n = b.readUInt32LE(st.o); st.o += 4; return Array.from({ length: n }, () => read(t.vec, b, st)); }
    if (t.option) { const has = b[st.o++]; return has ? read(t.option, b, st) : null; }
    if (t.array) return Array.from({ length: t.array[1] }, () => read(t.array[0], b, st));
    if (t.defined) { const d = types[t.defined.name ?? t.defined]; const out = {}; for (const f of d.type.fields) out[f.name] = read(f.type, b, st); return out; }
    throw new Error('type ' + JSON.stringify(t));
  };
  return { decodeType(name, b, off = 8) { const st = { o: off }; return read({ defined: { name } }, b, st); }, decode(b) {
    const ev = events.find((e) => b.subarray(0, 8).equals(e.disc)); if (!ev) return null;
    const st = { o: 8 }; const out = { _event: ev.name };
    try { for (const f of types[ev.name].type.fields) out[f.name] = read(f.type, b, st); } catch { return { _event: ev.name, _error: true }; }
    out._len = b.length; out._end = st.o; return out;
  } };
}
