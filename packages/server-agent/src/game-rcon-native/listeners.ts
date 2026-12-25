/**
 * Where a bare-metal game itself listens for RCON (#600), from the kernel's world-readable socket
 * tables. Any user of the server can take a port while the game doesn't listen and collect the
 * password, so before each login every socket that would get it must be the game user's. A game
 * bound to the server's own address alone (LinuxGSM's `ip`) is reached there: what a server sends
 * to its own address never leaves it.
 */

export type RconEndpoint =
  | { readonly address: string }
  | { readonly code: "rcon-not-listening" | "rcon-port-taken" };

const LOOPBACK = "127.0.0.1";
/** 127.0.0.1, any address, and both as the IPv6 table has them. */
const REACHES_LOOPBACK = /^(?:0100007F|0{8}|0{32}|0{16}FFFF0000(?:0100007F|0{8}))$/;
const IPV4 = /^(?:0{16}FFFF0000)?([0-9A-F]{8})$/;

/** `tables` are `/proc/net/tcp` and `tcp6` for `source`, `udp` and `udp6` for `bercon`. */
export function rconEndpoint(
  protocol: "source" | "bercon",
  port: number,
  uid: number,
  tables: readonly string[],
): RconEndpoint {
  const wanted = port.toString(16).toUpperCase().padStart(4, "0");
  const sockets = tables.flatMap((table) =>
    table
      .split("\n")
      .slice(1)
      .flatMap((line) => {
        // The second field is the local address and port, the fourth the state, the eighth the user.
        const fields = line.trim().split(/\s+/);
        const [address = "", at] = (fields[1] ?? "").split(":");
        // 0A is a listening TCP socket.
        if (at !== wanted || (protocol === "source" && fields[3] !== "0A")) return [];
        return [{ address, own: fields[7] === String(uid) }];
      }),
  );
  if (sockets.length === 0) return { code: "rcon-not-listening" };
  const loopback = sockets.filter((one) => REACHES_LOOPBACK.test(one.address));
  if (loopback.some((one) => one.own)) {
    return loopback.every((one) => one.own) ? { address: LOOPBACK } : { code: "rcon-port-taken" };
  }
  for (const { address, own } of sockets) {
    const bytes = IPV4.exec(address)?.[1];
    if (!own || bytes === undefined || REACHES_LOOPBACK.test(address)) continue;
    const rivals = sockets.filter((one) => IPV4.exec(one.address)?.[1] === bytes && !one.own);
    if (rivals.length > 0) return { code: "rcon-port-taken" };
    const parts = bytes.match(/../g) ?? [];
    return {
      address: parts
        .reverse()
        .map((part) => Number.parseInt(part, 16))
        .join("."),
    };
  }
  return { code: "rcon-port-taken" };
}
