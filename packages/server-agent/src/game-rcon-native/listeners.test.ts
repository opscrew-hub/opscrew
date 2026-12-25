import { describe, expect, it } from "vitest";
import { rconEndpoint } from "./listeners";

/** Where the game itself listens for RCON, from the kernel's socket tables (#600). */

const HEAD = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid";
const row = (local: string, uid: number, state = "0A") =>
  `   0: ${local} 00000000:0000 ${state} 00000000:00000000 00:00000000 00000000  ${uid}        0 1`;
const table = (...rows: string[]) => `${[HEAD, ...rows].join("\n")}\n`;
// 27015 is 6987 in hex; addresses are little-endian.
const [ANY, LOOP, OWN] = ["00000000:6987", "0100007F:6987", "0A00000A:6987"];
const ANY6 = `${"0".repeat(32)}:6987`;
const MAPPED = "0000000000000000FFFF00000A00000A:6987";

describe("rconEndpoint", () => {
  const at = (tcp: string, tcp6 = table(), protocol: "source" | "bercon" = "source") =>
    rconEndpoint(protocol, 27015, 1001, [tcp, tcp6]);

  it("takes the loopback address when the game listens there or everywhere", () => {
    for (const local of [ANY, LOOP]) {
      expect(at(table(row(local, 1001)))).toEqual({ address: "127.0.0.1" });
    }
    expect(at(table(), table(row(ANY6, 1001)))).toEqual({ address: "127.0.0.1" });
  });

  it("takes the server's own address when the game listens only there", () => {
    expect(at(table(row(OWN, 1001)))).toEqual({ address: "10.0.0.10" });
    expect(at(table(), table(row(MAPPED, 1001)))).toEqual({ address: "10.0.0.10" });
  });

  it("refuses a port someone else holds, wherever the password would go", () => {
    expect(at(table(row(LOOP, 1002)))).toEqual({ code: "rcon-port-taken" });
    expect(at(table(row(ANY, 1001), row(LOOP, 1002)))).toEqual({ code: "rcon-port-taken" });
    expect(at(table(row(OWN, 1002)))).toEqual({ code: "rcon-port-taken" });
  });

  it("says when nothing listens: another port, or a connection that isn't a listener", () => {
    expect(at(table())).toEqual({ code: "rcon-not-listening" });
    expect(at(table(row("00000000:1F90", 1001)))).toEqual({ code: "rcon-not-listening" });
    expect(at(table(row(LOOP, 1001, "01")))).toEqual({ code: "rcon-not-listening" });
  });

  it("reads UDP sockets, which have no listening state", () => {
    expect(at(table(row(LOOP, 1001, "07")), table(), "bercon")).toEqual({ address: "127.0.0.1" });
  });
});
