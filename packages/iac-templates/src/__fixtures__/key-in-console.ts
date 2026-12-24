/** A game's console with the end of a private key in it, for the game agents' tests. */
import { fakeSecret } from "@opscrew/core/testing";

const MARK = "[REDACTED]";

/** The console's lines, and the same lines as an agent shows them. */
export function keyInConsole(): { lines: string[]; masked: string[] } {
  const body = fakeSecret("private-key-pem", "console").split("\n").slice(1, -1).join("");
  const at = (start: number, length: number) => body.slice(start, start + length);
  const short = `${at(1, 21)}Q==`;
  const end = `-----END ${["PRIVATE", "KEY"].join(" ")}-----`;
  const checksum = `sha384-${at(200, 64)}`;
  const pairs: [string, string][] = [
    ["[10:00:01] Server started", "[10:00:01] Server started"],
    // The key's start is not in the console any more.
    [at(0, 64), MARK],
    [`\u001b[32m${at(64, 64)}\u001b[0m`, `\u001b[32m${MARK}\u001b[0m`],
    [short, MARK],
    [end, end],
    ["Player Steve99", "Player Steve99"],
    // OpenSSH's lines, with another line between them.
    [`[key] ${at(100, 70)}`, `[key] ${MARK}`],
    ["[10:00:02] saved", "[10:00:02] saved"],
    [`[key] ${short}`, `[key] ${MARK}`],
    // Older tools' lines, two on one line.
    [`${at(0, 76)}\\n${at(76, 76)}`, `${MARK}\\n${MARK}`],
    ["joined", "joined"],
    [`{"msg":"${at(0, 64)}"}`, `{"msg":"${MARK}"}`],
    [`{"msg":"${short}"}`, `{"msg":"${MARK}"}`],
    // A setting with a very long name.
    [`SECRET_${"x".repeat(200)}=hidden1`, `SECRET_${"x".repeat(200)}=${MARK}`],
    // Not a key: a checksum, a hash, a longer run.
    [checksum, checksum],
    ["a1".repeat(32), "a1".repeat(32)],
    [`mod ${at(300, 90)}`, `mod ${at(300, 90)}`],
    ["Listening on 0.0.0.0:27015", "Listening on 0.0.0.0:27015"],
    ["Player Alex2B", "Player Alex2B"],
  ];
  return { lines: pairs.map(([line]) => line), masked: pairs.map(([, shown]) => shown) };
}
