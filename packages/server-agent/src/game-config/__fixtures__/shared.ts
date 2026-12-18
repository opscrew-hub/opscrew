/**
 * The fixtures every adapter's tests share, made at test time because they are bytes a text file
 * in the repository can't hold or shouldn't (tasks.md "Fixtures").
 */

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

/** Joins byte runs into one array. */
function concat(...parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Builders for the shared fixtures, by file name. */
export const SHARED_FIXTURES = {
  /** A JSON file that starts with a UTF-8 byte order mark. */
  "bom.json": () =>
    concat(
      Uint8Array.of(0xef, 0xbb, 0xbf),
      encode('{\n  "maxPlayers": 16,\n  "visible": true\n}\n'),
    ),
  /** An INI file whose third line holds bytes that aren't UTF-8. */
  "not-utf8.ini": () =>
    concat(
      encode("[ServerSettings]\nMaxPlayers=16\nServerTitle="),
      Uint8Array.of(0xff, 0xfe),
      encode("\n"),
    ),
  /** A properties file with a NUL character on its second line. */
  "nul.properties": () => encode("motd=Welcome\nmax-players=20\u0000\ndifficulty=easy\n"),
  /** A key=value file with a carriage return that no line feed follows. */
  "lone-cr.txt": () => encode("motd=Welcome\rmaxplayers=20\n"),
  /** A JSON file of 1 MiB and one byte. */
  "too-large.json": () => {
    const head = '{\n  "motd": "';
    const tail = '"\n}\n';
    return encode(`${head}${"a".repeat(1024 * 1024 + 1 - head.length - tail.length)}${tail}`);
  },
} as const satisfies Record<string, () => Uint8Array>;
