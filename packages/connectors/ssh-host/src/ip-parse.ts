/**
 * Pure IPv4/IPv6 CIDR canonicalization helpers shared between `types.ts` and `parse.ts` without
 * introducing a runtime circular dependency through `facts.ts`.
 */

/** The 32-bit value of a dotted IPv4 address (no leading zeros), or null. */
export function ipv4Value(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = value * 256 + Number(part);
  }
  return value;
}

/**
 * An IPv4 network in the form iptables prints it, so OpsCrew finds its rules again: host bits
 * cleared and no `/32` suffix. Null when `text` is not an IPv4 address or network.
 */
export function canonicalIpv4Cidr(text: string): string | null {
  const [address = "", prefixText, extra] = text.trim().split("/");
  if (extra !== undefined) return null;
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
  const value = ipv4Value(address);
  const prefix = prefixText === undefined ? 32 : Number(prefixText);
  if (value === null || prefix > 32) return null;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const network = (value & mask) >>> 0;
  const dotted = [24, 16, 8, 0].map((shift) => (network >>> shift) & 255).join(".");
  return prefix === 32 ? dotted : `${dotted}/${prefix}`;
}

/** The 128-bit value of an IPv6 address in hex groups (no embedded IPv4, no zone), or null. */
export function ipv6Value(address: string): bigint | null {
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const groups = (part: string | undefined) => (part ? part.split(":") : []);
  const head = groups(halves[0]);
  const tail = groups(halves[1]);
  if (![...head, ...tail].every((group) => /^[0-9A-Fa-f]{1,4}$/.test(group))) return null;
  const missing = 8 - head.length - tail.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const all = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  return all.reduce((value, group) => (value << 16n) | BigInt(Number.parseInt(group, 16)), 0n);
}

/** An IPv6 address as glibc's inet_ntop prints it (and nft): lower case, the longest zero run `::`. */
function ipv6Text(value: bigint): string {
  const groups = Array.from({ length: 8 }, (_, i) =>
    Number((value >> BigInt(112 - 16 * i)) & 0xffffn),
  );
  let best = { start: 0, length: 0 };
  for (let start = 0; start < 8; start += 1) {
    let end = start;
    while (end < 8 && groups[end] === 0) end += 1;
    if (end - start > best.length) best = { start, length: end - start };
  }
  const hex = groups.map((group) => group.toString(16));
  if (best.length < 2) return hex.join(":");
  const head = hex.slice(0, best.start).join(":");
  const tail = hex.slice(best.start + best.length).join(":");
  return `${head}::${tail}`;
}

/**
 * An SSH source (`harden.firewall.sshFrom` of a runner machine) in the form nft prints it, so
 * OpsCrew finds its rules again: an IPv4 or IPv6 address or network, host bits cleared, without
 * `/32` or `/128`. Null for anything else, for `/0` (every address), and for IPv6 addresses whose
 * first 80 bits are zero (IPv4-mapped and other special forms, which nft prints differently).
 */
export function canonicalSshSource(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.includes(":")) {
    const network = canonicalIpv4Cidr(trimmed);
    return network === null || network.endsWith("/0") ? null : network;
  }
  const [address = "", prefixText, extra] = trimmed.split("/");
  if (extra !== undefined) return null;
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
  const value = ipv6Value(address);
  const prefix = prefixText === undefined ? 128 : Number(prefixText);
  if (value === null || prefix < 1 || prefix > 128) return null;
  const network = (value >> BigInt(128 - prefix)) << BigInt(128 - prefix);
  if (network >> 48n === 0n) return null;
  const printed = ipv6Text(network);
  return prefix === 128 ? printed : `${printed}/${prefix}`;
}
