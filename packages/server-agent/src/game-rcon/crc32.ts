/**
 * CRC32 (the IEEE polynomial, as zlib computes it) for the `bercon` adapter's packet header
 * (feature 091, research.md R6). Node 18, the native agents' floor, has no `zlib.crc32`, so the
 * fragment carries this table instead. No imports: it is bundled into the agents' fragment.
 */

/** The CRC of every byte value, for the reflected polynomial 0xEDB88320. */
const TABLE = Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
  return crc >>> 0;
});

/** The CRC32 of `bytes`, as an unsigned 32-bit number. */
export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
