/**
 * HMAC-MD4 (RFC 1320, RFC 2104), which DarkPlaces checks a console command with (#601). Node's own
 * OpenSSL no longer has MD4 by default. Used for nothing but that game's console: MD4 is broken as
 * a hash, and the 32 random characters it is keyed with are what keeps the password unguessable.
 */

const ROUNDS = [
  {
    add: 0,
    order: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
    shifts: [3, 7, 11, 19],
    mix: (x: number, y: number, z: number) => (x & y) | (~x & z),
  },
  {
    add: 0x5a827999,
    order: [0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15],
    shifts: [3, 5, 9, 13],
    mix: (x: number, y: number, z: number) => (x & y) | (x & z) | (y & z),
  },
  {
    add: 0x6ed9eba1,
    order: [0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15],
    shifts: [3, 9, 11, 15],
    mix: (x: number, y: number, z: number) => x ^ y ^ z,
  },
] as const;

export function md4(input: Uint8Array): Buffer {
  const padded = Buffer.alloc(((input.length + 8) >> 6) * 64 + 64);
  padded.set(input);
  padded[input.length] = 0x80;
  padded.writeUInt32LE((input.length * 8) >>> 0, padded.length - 8);
  padded.writeUInt32LE(Math.floor(input.length / 0x20000000), padded.length - 4);
  let state: [number, number, number, number] = [0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476];
  for (let block = 0; block < padded.length; block += 64) {
    let [a, b, c, d] = state;
    for (const { add, order, shifts, mix } of ROUNDS) {
      for (const [step, word] of order.entries()) {
        const sum = (a + mix(b, c, d) + padded.readUInt32LE(block + word * 4) + add) >>> 0;
        const shift = shifts[step % 4] ?? 0;
        [a, b, c, d] = [d, ((sum << shift) | (sum >>> (32 - shift))) >>> 0, b, c];
      }
    }
    state = [
      (state[0] + a) >>> 0,
      (state[1] + b) >>> 0,
      (state[2] + c) >>> 0,
      (state[3] + d) >>> 0,
    ];
  }
  const out = Buffer.alloc(16);
  for (const [index, word] of state.entries()) out.writeUInt32LE(word, index * 4);
  return out;
}

export function hmacMd4(key: string, data: Uint8Array): Buffer {
  const text = Buffer.from(key, "utf8");
  const block = Buffer.alloc(64);
  block.set(text.length > 64 ? md4(text) : text);
  const pad = (byte: number) => Buffer.from(block.map((value) => value ^ byte));
  return md4(Buffer.concat([pad(0x5c), md4(Buffer.concat([pad(0x36), data]))]));
}
