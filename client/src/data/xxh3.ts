/**
 * XXH3-64 with seed 0 and the default secret: the hash of T04-004's series key (Go
 * `internal/keyhash`, `github.com/zeebo/xxh3`). The client uses it where a design names xxh3 for a
 * key it makes itself, such as a joined table row's `j:` key (T22 §4.7.2). It is a direct port of
 * the reference algorithm on `BigInt`, for short keys (a few hundred bytes), not bulk data.
 */

const M64 = (1n << 64n) - 1n;
const P32_1 = 0x9e3779b1n;
const P32_2 = 0x85ebca77n;
const P32_3 = 0xc2b2ae3dn;
const P64_1 = 0x9e3779b185ebca87n;
const P64_2 = 0xc2b2ae3d27d4eb4fn;
const P64_3 = 0x165667b19e3779f9n;
const P64_4 = 0x85ebca77c2b2ae63n;
const P64_5 = 0x27d4eb2f165667c5n;
const MX1 = 0x165667919e3779f9n;
const MX2 = 0x9fb21c651e98df25n;

/** The default secret (kSecret), 192 bytes. */
const SECRET = new Uint8Array([
  0xb8, 0xfe, 0x6c, 0x39, 0x23, 0xa4, 0x4b, 0xbe, 0x7c, 0x01, 0x81, 0x2c, 0xf7, 0x21, 0xad, 0x1c,
  0xde, 0xd4, 0x6d, 0xe9, 0x83, 0x90, 0x97, 0xdb, 0x72, 0x40, 0xa4, 0xa4, 0xb7, 0xb3, 0x67, 0x1f,
  0xcb, 0x79, 0xe6, 0x4e, 0xcc, 0xc0, 0xe5, 0x78, 0x82, 0x5a, 0xd0, 0x7d, 0xcc, 0xff, 0x72, 0x21,
  0xb8, 0x08, 0x46, 0x74, 0xf7, 0x43, 0x24, 0x8e, 0xe0, 0x35, 0x90, 0xe6, 0x81, 0x3a, 0x26, 0x4c,
  0x3c, 0x28, 0x52, 0xbb, 0x91, 0xc3, 0x00, 0xcb, 0x88, 0xd0, 0x65, 0x8b, 0x1b, 0x53, 0x2e, 0xa3,
  0x71, 0x64, 0x48, 0x97, 0xa2, 0x0d, 0xf9, 0x4e, 0x38, 0x19, 0xef, 0x46, 0xa9, 0xde, 0xac, 0xd8,
  0xa8, 0xfa, 0x76, 0x3f, 0xe3, 0x9c, 0x34, 0x3f, 0xf9, 0xdc, 0xbb, 0xc7, 0xc7, 0x0b, 0x4f, 0x1d,
  0x8a, 0x51, 0xe0, 0x4b, 0xcd, 0xb4, 0x59, 0x31, 0xc8, 0x9f, 0x7e, 0xc9, 0xd9, 0x78, 0x73, 0x64,
  0xea, 0xc5, 0xac, 0x83, 0x34, 0xd3, 0xeb, 0xc3, 0xc5, 0x81, 0xa0, 0xff, 0xfa, 0x13, 0x63, 0xeb,
  0x17, 0x0d, 0xdd, 0x51, 0xb7, 0xf0, 0xda, 0x49, 0xd3, 0x16, 0x55, 0x26, 0x29, 0xd4, 0x68, 0x9e,
  0x2b, 0x16, 0xbe, 0x58, 0x7d, 0x47, 0xa1, 0xfc, 0x8f, 0xf8, 0xb8, 0xd1, 0x7a, 0xd0, 0x31, 0xce,
  0x45, 0xcb, 0x3a, 0x8f, 0x95, 0x16, 0x04, 0x28, 0xaf, 0xd7, 0xfb, 0xca, 0xbb, 0x4b, 0x40, 0x7e,
]);

const STRIPE = 64;
const STRIPES_PER_BLOCK = (SECRET.length - STRIPE) / 8;
const BLOCK = STRIPE * STRIPES_PER_BLOCK;

function r32(b: Uint8Array, i: number): bigint {
  return BigInt(
    ((b[i] ?? 0) | ((b[i + 1] ?? 0) << 8) | ((b[i + 2] ?? 0) << 16) | ((b[i + 3] ?? 0) << 24)) >>>
      0,
  );
}

function r64(b: Uint8Array, i: number): bigint {
  return r32(b, i) | (r32(b, i + 4) << 32n);
}

const mul = (a: bigint, b: bigint): bigint => (a * b) & M64;
const add = (a: bigint, b: bigint): bigint => (a + b) & M64;
const rotl = (x: bigint, r: bigint): bigint => ((x << r) | (x >> (64n - r))) & M64;

function swap64(x: bigint): bigint {
  let out = 0n;
  for (let i = 0n; i < 8n; i++) out |= ((x >> (8n * i)) & 0xffn) << (8n * (7n - i));
  return out;
}

function fold(a: bigint, b: bigint): bigint {
  const p = a * b;
  return (p & M64) ^ (p >> 64n);
}

function avalanche(h: bigint): bigint {
  h ^= h >> 37n;
  h = mul(h, MX1);
  return h ^ (h >> 32n);
}

function avalanche64(h: bigint): bigint {
  h ^= h >> 33n;
  h = mul(h, P64_2);
  h ^= h >> 29n;
  h = mul(h, P64_3);
  return h ^ (h >> 32n);
}

function rrmxmx(h: bigint, len: bigint): bigint {
  h ^= rotl(h, 49n) ^ rotl(h, 24n);
  h = mul(h, MX2);
  h ^= add(h >> 35n, len);
  h = mul(h, MX2);
  return h ^ (h >> 28n);
}

const mix16 = (b: Uint8Array, i: number, s: number): bigint =>
  fold(r64(b, i) ^ r64(SECRET, s), r64(b, i + 8) ^ r64(SECRET, s + 8));

function accumulate512(acc: bigint[], b: Uint8Array, i: number, s: number): void {
  for (let k = 0; k < 8; k++) {
    const data = r64(b, i + 8 * k);
    const key = data ^ r64(SECRET, s + 8 * k);
    acc[k ^ 1] = add(acc[k ^ 1] ?? 0n, data);
    acc[k] = add(acc[k] ?? 0n, (key & 0xffffffffn) * (key >> 32n));
  }
}

function scramble(acc: bigint[], s: number): void {
  for (let k = 0; k < 8; k++) {
    let a = acc[k] ?? 0n;
    a ^= a >> 47n;
    a ^= r64(SECRET, s + 8 * k);
    acc[k] = mul(a, P32_1);
  }
}

function long(b: Uint8Array): bigint {
  const len = b.length;
  const acc = [P32_3, P64_1, P64_2, P64_3, P64_4, P32_2, P64_5, P32_1];
  const blocks = Math.floor((len - 1) / BLOCK);
  for (let n = 0; n < blocks; n++) {
    for (let st = 0; st < STRIPES_PER_BLOCK; st++)
      accumulate512(acc, b, n * BLOCK + st * STRIPE, st * 8);
    scramble(acc, SECRET.length - STRIPE);
  }
  const stripes = Math.floor((len - 1 - BLOCK * blocks) / STRIPE);
  for (let st = 0; st < stripes; st++) accumulate512(acc, b, blocks * BLOCK + st * STRIPE, st * 8);
  accumulate512(acc, b, len - STRIPE, SECRET.length - STRIPE - 7);
  let h = mul(BigInt(len), P64_1);
  for (let k = 0; k < 4; k++)
    h = add(
      h,
      fold(
        (acc[2 * k] ?? 0n) ^ r64(SECRET, 11 + 16 * k),
        (acc[2 * k + 1] ?? 0n) ^ r64(SECRET, 19 + 16 * k),
      ),
    );
  return avalanche(h);
}

/** XXH3-64 (seed 0) of `b`. */
export function xxh3(b: Uint8Array): bigint {
  const len = b.length;
  const l = BigInt(len);
  if (len === 0) return avalanche64(r64(SECRET, 56) ^ r64(SECRET, 64));
  if (len <= 3) {
    const c1 = BigInt(b[0] ?? 0);
    const c2 = BigInt(b[len >> 1] ?? 0);
    const c3 = BigInt(b[len - 1] ?? 0);
    const combined = (c1 << 16n) | (c2 << 24n) | c3 | (l << 8n);
    return avalanche64(combined ^ (r32(SECRET, 0) ^ r32(SECRET, 4)));
  }
  if (len <= 8) {
    const in64 = add(r32(b, len - 4), r32(b, 0) << 32n);
    return rrmxmx(in64 ^ (r64(SECRET, 8) ^ r64(SECRET, 16)), l);
  }
  if (len <= 16) {
    const lo = r64(b, 0) ^ (r64(SECRET, 24) ^ r64(SECRET, 32));
    const hi = r64(b, len - 8) ^ (r64(SECRET, 40) ^ r64(SECRET, 48));
    return avalanche(add(add(add(l, swap64(lo)), hi), fold(lo, hi)));
  }
  if (len <= 128) {
    let h = mul(l, P64_1);
    if (len > 32) {
      if (len > 64) {
        if (len > 96) {
          h = add(h, mix16(b, 48, 96));
          h = add(h, mix16(b, len - 64, 112));
        }
        h = add(h, mix16(b, 32, 64));
        h = add(h, mix16(b, len - 48, 80));
      }
      h = add(h, mix16(b, 16, 32));
      h = add(h, mix16(b, len - 32, 48));
    }
    h = add(h, mix16(b, 0, 0));
    h = add(h, mix16(b, len - 16, 16));
    return avalanche(h);
  }
  if (len <= 240) {
    let h = mul(l, P64_1);
    for (let i = 0; i < 8; i++) h = add(h, mix16(b, 16 * i, 16 * i));
    h = avalanche(h);
    const rounds = Math.floor(len / 16);
    for (let i = 8; i < rounds; i++) h = add(h, mix16(b, 16 * i, 16 * (i - 8) + 3));
    h = add(h, mix16(b, len - 16, 136 - 17));
    return avalanche(h);
  }
  return long(b);
}

/** 16 lower-case hex digits of xxh3 of `s`'s UTF-8 bytes. */
export function xxh3Hex(s: string | Uint8Array): string {
  const b = typeof s === 'string' ? new TextEncoder().encode(s) : s;
  return xxh3(b).toString(16).padStart(16, '0');
}
