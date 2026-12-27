import { LINUXGSM_RCON_GAMES, type LinuxGsmRconGame } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { gameLog, type RconGame, type RconSettings, setRconFiles } from "./settings";

/** RCON's settings in each LinuxGSM game's own files (#600, #601): a table test over every entry. */

const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | undefined) => new TextDecoder("utf-8").decode(data);
const PASSWORD = "a1".repeat(16);
const ROTATED = "b2".repeat(16);
const RANDOM = "c3".repeat(16);
const ON: RconSettings = { port: 27020, password: PASSWORD };

const SOURCE_CFG = `// Server settings\r\nhostname "My server" // shown in the list\r\nrcon_password "ADMINPASSWORD"\r\nsv_password ""\r\nexec banned_user.cfg\r\n`;
const PACKED = `[/Script/Pal.PalGameWorldSettings]\nOptionSettings=(Difficulty=None,ServerName="A, (b)",AdminPassword="",PublicPort=8211,RCONEnabled=False,RCONPort=25575,Region="")\n`;

/** Each game's file as LinuxGSM or the game writes it, and what stands in it once RCON is on. */
const FILES: Record<string, { before: (string | undefined)[]; on: string[][]; off: string[][] }> = {
  cs2server: {
    before: [`// CS2\nhostname "x"\n`],
    on: [[`rcon_password ${PASSWORD}\n`]],
    off: [["rcon_password "]],
  },
  cod4server: {
    before: [
      `set sv_hostname "x"\r\nset rcon_password "ADMINPASSWORD"\r\nset g_gametype "war"\r\n`,
    ],
    on: [[`set rcon_password "${PASSWORD}"\r\n`]],
    off: [[`set rcon_password ""\r\n`]],
  },
  mcserver: {
    before: [
      "#Minecraft server properties\nmotd=A\\u00A7b\nrcon.port=25575\nenable-rcon=false\nrcon.password=\n",
    ],
    on: [["enable-rcon=true\n", "rcon.port=27020\n", `rcon.password=${PASSWORD}\n`]],
    off: [["enable-rcon=false\n", `rcon.password=${RANDOM}\n`]],
  },
  fctrserver: {
    before: [`steamuser="x" # note\n`],
    on: [['rconport="27020"\n', `rconpassword="${PASSWORD}"\n`]],
    off: [['rconport="27020"\n', `rconpassword="${RANDOM}"\n`]],
  },
  ceserver: {
    before: [undefined],
    on: [["[RconPlugin]\n", "RconEnabled=1\n", "RconPort=27020\n", `RconPassword=${PASSWORD}\n`]],
    off: [["RconEnabled=0\n", `RconPassword=${RANDOM}\n`]],
  },
  squadserver: {
    before: [
      "// Address\r\nIP=0.0.0.0\r\nPort=21114\r\nPassword=Password1\r\nMaxConnections=5\r\n",
    ],
    on: [
      ["IP=127.0.0.1\r\n", "Port=27020\r\n", `Password=${PASSWORD}\r\n`, "MaxConnections=5\r\n"],
    ],
    off: [["Password=\r\n"]],
  },
  arkserver: {
    before: [
      "[ServerSettings]\nRCONPort=27020\nServerPassword=\n[SessionSettings]\nSessionName=x\n",
    ],
    on: [
      [
        "RCONEnabled=True\n",
        `ServerAdminPassword=${PASSWORD}\n`,
        "[SessionSettings]\nSessionName=x\n",
      ],
    ],
    off: [["RCONEnabled=False\n", `ServerAdminPassword=${RANDOM}\n`]],
  },
  pwserver: {
    before: [PACKED],
    on: [
      [
        `ServerName="A, (b)",AdminPassword="${PASSWORD}",PublicPort=8211,RCONEnabled=True,RCONPort=27020,Region="")`,
      ],
    ],
    off: [[`AdminPassword="${RANDOM}",PublicPort=8211,RCONEnabled=False,`]],
  },
  pzserver: {
    before: ["# RCON\nRCONPort=27015\n\nRCONPassword=\nPVP=true\n"],
    on: [["RCONPort=27020\n", `RCONPassword=${PASSWORD}\n`, "PVP=true\n"]],
    off: [[`RCONPassword=${RANDOM}\n`]],
  },
  mhserver: {
    before: ["[/Script/Mordhau.MordhauGameSession]\nRconPassword=\nRconPort=0\nMaxSlots=16\n"],
    on: [[`RconPassword=${PASSWORD}\n`, "RconPort=27020\n", "MaxSlots=16\n"]],
    off: [[`RconPassword=${RANDOM}\n`]],
  },
  sbserver: {
    before: [
      '{\n  "rconServerBind" : "::",\n  "rconServerPassword" : "shared",\n  "rconServerPort" : 21026,\n  "runRconServer" : true,\n  "serverName" : "x"\n}\n',
    ],
    on: [
      [
        '"rconServerBind" : "127.0.0.1"',
        `"rconServerPassword" : "${PASSWORD}"`,
        '"rconServerPort" : 27020',
        '"runRconServer" : true',
        '"serverName" : "x"',
      ],
    ],
    off: [['"runRconServer" : false', `"rconServerPassword" : "${RANDOM}"`]],
  },
  avserver: {
    before: ["[Game]\nSeed=x\n[Networking]\nport=27000\nrconIp=\nrconPassword=\nrconPort=27015\n"],
    on: [["rconIp=127.0.0.1\n", `rconPassword=${PASSWORD}\n`, "rconPort=27020\n", "port=27000\n"]],
    off: [[`rconPassword=${RANDOM}\n`]],
  },
  hzserver: {
    before: ['[Host Settings]\nServerName="x"\nRCONEnabled=false\nRConPort=8888\nRCONPass=""\n'],
    on: [["RCONEnabled=true\n", "RConPort=27020\n", `RCONPass="${PASSWORD}"\n`]],
    off: [["RCONEnabled=false\n", `RCONPass="${RANDOM}"\n`]],
  },
  ohdserver: {
    before: [
      "[/Script/RCON.RCONServerSystem]\nbEnabled=False\nListenPort=7779\nPassword=x\nMaxActiveConnections=5\n",
      undefined,
    ],
    on: [
      ["bEnabled=True\n", "ListenPort=27020\n", `Password=${PASSWORD}\n`],
      ['rconport="27020"\n'],
    ],
    off: [["bEnabled=False\n", `Password=${RANDOM}\n`], []],
  },
  ecoserver: {
    before: ['{\n  "PublicServer": true,\n  "RconServerPort": 3002\n}'],
    on: [
      [
        '"RconServerPort": 27020',
        `"RconPassword": "${PASSWORD}"`,
        '"RconIPAddress": "127.0.0.1"',
        '"PublicServer": true',
      ],
    ],
    off: [['"RconPassword": ""']],
  },
  // GoldSrc's default configs, but for the two without the password's line.
  csserver: {
    before: [SOURCE_CFG],
    on: [[`rcon_password "${PASSWORD}"\r\n`]],
    off: [['rcon_password ""\r\n']],
  },
  nsserver: {
    before: ['hostname "x"\nsv_lan 0\n'],
    on: [[`rcon_password ${PASSWORD}\n`]],
    off: [['rcon_password ""\n']],
  },
  q3server: {
    before: [
      '// Quake III\nset sv_hostname "x"\nset rconpassword "adminAb3_9xYz"\nset g_gametype 0\n',
    ],
    on: [[`set rconpassword "${PASSWORD}"\n`]],
    off: [['set rconpassword ""\n']],
  },
  jk2server: {
    before: [
      'seta sv_hostname "x"\nseta rconPassword "ADMINPASSWORD"\n//use /rconpassword <password>\n',
    ],
    on: [[`seta rconPassword "${PASSWORD}"\n`]],
    off: [['seta rconPassword ""\n']],
  },
  q2server: {
    before: ['set hostname "x"\nset rcon_password "ADMINPASSWORD"\n'],
    on: [[`set rcon_password "${PASSWORD}"\n`]],
    off: [['set rcon_password ""\n']],
  },
  xntserver: {
    before: [
      'hostname "x"\nrcon_password "ADMINPASSWORD"\n//rcon_restricted_password "" // see below\n',
    ],
    on: [[`rcon_password "${PASSWORD}"\n`, '//rcon_restricted_password ""']],
    off: [['rcon_password ""\n']],
  },
  // The licence key and the commented line stay as they are.
  fivemserver: {
    before: [
      'endpoint_add_udp "0.0.0.0:30120"\nsv_licenseKey "x"\nsets locale "en-US"\n#rcon_password ""\nset steam_webApiKey "none"\n',
    ],
    on: [[`\nrcon_password ${PASSWORD}\n`, 'sv_licenseKey "x"\n', '\n#rcon_password ""\n']],
    off: [["\nrcon_password "]],
  },
  // LinuxGSM's own line sets a name these two games don't read.
  cod2server: {
    before: ['set sv_hostname "x"\nset rconpassword "ADMINPASSWORD"\n'],
    on: [[`set rcon_password ${PASSWORD}\n`, 'set rconpassword "ADMINPASSWORD"\n']],
    off: [['set rcon_password ""\n']],
  },
  rustserver: {
    before: ['rconpassword="mine"\nservername="x"\n'],
    on: [['rconweb="1"\n', 'rconport="27020"\n', `rconpassword="${PASSWORD}"\n`]],
    off: [['rconport="27020"\nrconweb="1"\n', `rconpassword="${RANDOM}"\n`]],
  },
  sdtdserver: {
    before: [
      `<?xml version="1.0"?>\n<ServerSettings>\n  <property name="ServerPort" value="26900" /> <!-- Port -->\n  <property name="TelnetEnabled" value="true" /> <!-- telnet -->\n  <property name="TelnetPort" value="8081" />\n  <property name="TelnetPassword" value="" />\n</ServerSettings>\n`,
    ],
    on: [
      [
        '<property name="TelnetEnabled" value="true" /> <!-- telnet -->\n',
        '<property name="TelnetPort" value="27020" />\n',
        `<property name="TelnetPassword" value="${PASSWORD}" />\n`,
      ],
    ],
    // LinuxGSM stops the game over this console, so it stays on, with a password nobody keeps.
    off: [['name="TelnetEnabled" value="true"', `name="TelnetPassword" value="${RANDOM}"`]],
  },
  arma3server: {
    before: [undefined],
    on: [[`RConPassword ${PASSWORD}\n`, "RConPort 27020\n", "RConIP 127.0.0.1\n"]],
    off: [[]],
  },
};
/** Games whose files have the same shape as another's. */
const LIKE: Record<string, string> = {
  pmcserver: "mcserver",
  squad44server: "squadserver",
  inssserver: "fctrserver",
  dayzserver: "arma3server",
  vsserver: "nsserver",
  ...Object.fromEntries(
    "etlserver wetserver rtcwserver sof2server codserver coduoserver"
      .split(" ")
      .map((script) => [script, "q3server"]),
  ),
  jk3server: "jk2server",
  wfserver: "q2server",
  qwserver: "xntserver",
  codwawserver: "cod2server",
};
const SOURCE_FILE = {
  before: [SOURCE_CFG],
  on: [[`rcon_password "${PASSWORD}"\r\n`, 'hostname "My server" // shown in the list\r\n']],
  off: [['rcon_password ""\r\n']],
};

const gameOf = (game: LinuxGsmRconGame): RconGame => ({
  writes: game.writes,
  ...(game.emptyIsOff ? { emptyIsOff: true } : {}),
  ...(game.adminPassword ? { adminPassword: true } : {}),
  ...(game.keepPassword ? { keepPassword: true } : {}),
});

/** The new bytes, or a failure that names the refusal. */
function set(game: RconGame, files: (Uint8Array | undefined)[], to: RconSettings | "off") {
  const result = setRconFiles(game, files, to === "off" ? { off: RANDOM } : to, PASSWORD);
  if ("refused" in result) throw new Error(result.refused);
  return result.files;
}

const WRITTEN = Object.entries(LINUXGSM_RCON_GAMES).filter(([, game]) => game.writes.length > 0);

describe.each(WRITTEN)("%s", (script, entry) => {
  const game = gameOf(entry);
  const sample = FILES[LIKE[script] ?? script] ?? SOURCE_FILE;
  const before = sample.before.map((one) => (one === undefined ? undefined : bytes(one)));
  const on = set(game, before, ON);

  it("writes the port, the password and what turns RCON on, keeping the rest", () => {
    expect(on).toHaveLength(entry.writes.length);
    for (const [index, wanted] of sample.on.entries()) {
      for (const part of wanted) expect(text(on[index]?.bytes)).toContain(part);
      expect(on[index]?.changed).toBe(true);
      // Every line that isn't RCON's stays, in its order.
      const kept = (sample.before[index] ?? "")
        .split(/(?<=\n)/)
        .filter((line) => !/rcon|telnet|password|bEnabled|ListenPort|^IP=|^Port=/i.test(line));
      let at = 0;
      for (const line of kept) {
        const found = text(on[index]?.bytes).indexOf(line.trimEnd(), at);
        expect(found, line).toBeGreaterThanOrEqual(at);
        at = found;
      }
    }
  });

  it("changes nothing the second time, and only the password after a rotation", () => {
    const again = set(
      game,
      on.map((file) => file.bytes),
      ON,
    );
    expect(again.map((file) => file.changed)).toEqual(on.map(() => false));
    expect(again.map((file) => text(file.bytes))).toEqual(on.map((file) => text(file.bytes)));
    const rotated = set(
      game,
      on.map((file) => file.bytes),
      { ...ON, password: ROTATED },
    );
    expect(rotated.map((file) => text(file.bytes))).toEqual(
      on.map((file) => text(file.bytes).replaceAll(PASSWORD, ROTATED)),
    );
  });

  it("turns RCON off, leaving no password OpsCrew keeps", () => {
    const off = set(
      game,
      on.map((file) => file.bytes),
      "off",
    );
    for (const [index, wanted] of sample.off.entries()) {
      for (const part of wanted) expect(text(off[index]?.bytes)).toContain(part);
      expect(text(off[index]?.bytes)).not.toContain(PASSWORD);
    }
  });

  it("refuses a file it can't read as its format, naming no content", () => {
    const broken = entry.writes.map(() => bytes(`{ "a"\u0000 = (\n${PASSWORD}`));
    const result = setRconFiles(game, broken, ON);
    expect(result).toHaveProperty("refused");
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    // Bytes that aren't UTF-8 are refused, never written back changed.
    expect(
      setRconFiles(
        game,
        entry.writes.map(() => new Uint8Array([0xff, 0x0a])),
        ON,
      ),
    ).toEqual({
      refused: "unsupported-content",
    });
  });

  it("creates only a file the table lets it create", () => {
    const missing = entry.writes.map(() => undefined);
    const result = setRconFiles(game, missing, ON);
    if (entry.writes.every((write) => write.create)) expect(result).toHaveProperty("files");
    else expect(result).toEqual({ refused: "missing-file" });
  });
});

describe("what a file may hold", () => {
  const entry = (script: string) => gameOf(LINUXGSM_RCON_GAMES[script] as LinuxGsmRconGame);
  const refused = (script: string, content: string, to: RconSettings = ON) =>
    setRconFiles(entry(script), [bytes(content)], to);

  it("refuses a Source config that sets the password twice or behind another command", () => {
    expect(refused("cssserver", 'rcon_password "a"\nrcon_password "b"\n')).toEqual({
      refused: "ambiguous",
    });
    expect(refused("cssserver", 'hostname "x"; rcon_password "b"\n')).toEqual({
      refused: "ambiguous",
    });
  });

  it("refuses LinuxGSM's config when a line could keep OpsCrew's from being read", () => {
    for (const line of ["exit 0", 'x="', "if true; then", "cat <<EOF", 'x="a" ; y=b', "x=$(id)"]) {
      expect(refused("fctrserver", `${line}\n`), line).toEqual({ refused: "unsupported-content" });
    }
    expect(refused("fctrserver", 'x="a"\r\n')).toEqual({ refused: "unsupported-content" });
  });

  it("keeps LinuxGSM's config last-line rule: OpsCrew's block goes to the end", () => {
    const on = set(entry("fctrserver"), [bytes("")], ON)[0]?.bytes;
    const moved = `${text(on)}rconport="1"`;
    const next = text(set(entry("fctrserver"), [bytes(moved)], ON)[0]?.bytes);
    expect(next.lastIndexOf('rconport="27020"')).toBeGreaterThan(next.indexOf('rconport="1"'));
    expect(next.match(/27020/g)).toHaveLength(1);
  });

  it("writes only a generated password and a port", () => {
    for (const password of ["short", `${PASSWORD}"; id`, `${PASSWORD}\n`]) {
      expect(() => refused("fctrserver", "", { port: 1, password })).toThrow("password");
    }
    expect(() => refused("fctrserver", "", { port: 70000, password: PASSWORD })).toThrow("port");
  });

  it("never replaces an admin password OpsCrew didn't write", () => {
    const ark = (value: string) => `[ServerSettings]\nServerAdminPassword=${value}\nRCONPort=1\n`;
    expect(refused("arkserver", ark("mine"))).toEqual({ refused: "password-in-use" });
    // LinuxGSM's own placeholder and what its install puts there, an empty one, and OpsCrew's own.
    for (const value of ["ADMINPASSWORD", "adminAb3_9xYz", "", ROTATED]) {
      const result = setRconFiles(entry("arkserver"), [bytes(ark(value))], ON, ROTATED);
      expect(result, value).toHaveProperty("files");
    }
    expect(refused("pwserver", PACKED.replace('AdminPassword=""', 'AdminPassword="mine"'))).toEqual(
      { refused: "password-in-use" },
    );
  });

  it("never replaces a password somebody set for a console players' port reaches (#601)", () => {
    const own = 'set rconpassword "mine"\n';
    expect(refused("q3server", own)).toEqual({ refused: "password-in-use" });
    expect(refused("csserver", 'rcon_password "mine"\n')).toEqual({ refused: "password-in-use" });
    const off = setRconFiles(entry("q3server"), [bytes(own)], { off: RANDOM }, PASSWORD);
    if ("refused" in off) throw new Error(off.refused);
    expect(off.files[0]?.changed).toBe(false);
  });

  it("finds what a GoldSrc config does with the game's log, and the files it runs (#601)", () => {
    for (const line of [
      "logaddress 203.0.113.7 27500",
      "  LogAddress_Add 203.0.113.7:27500",
      'log on; logaddress_add "203.0.113.7" 27500',
      'alias away "logaddress_add 203.0.113.7 27500"',
      "sv_downloadurl http://example.com/x; logaddress_add 203.0.113.7 27500",
      'hostname "a // b"; logaddress 203.0.113.7 27500',
      // The game ends a comment at a semicolon.
      "// mine; logaddress_add 203.0.113.7 27500",
      // The game takes every control character as a space, and needs none behind a quote.
      "\vlogaddress_add\v203.0.113.7 27500",
      '"logaddress_add"203.0.113.7 27500',
      '"logaddress_add""203.0.113.7" 27500',
    ]) {
      expect(gameLog(bytes(`${SOURCE_CFG}${line}\n`)).away, line).toBe(true);
    }
    for (const line of [
      "// logaddress 203.0.113.7 27500",
      "log on // logaddress 203.0.113.7 27500",
      "logaddress_delall",
      "logaddress_del 203.0.113.7 27500",
      '"logaddress_add"',
      "log on",
    ]) {
      expect(gameLog(bytes(`${SOURCE_CFG}${line}\n`)).away, line).toBe(false);
    }
    const text =
      'exec banned.cfg\r\nlog on;EXEC "sub/My.cfg"\n// exec no.cfg\nmapchangecfgfile map.cfg\n';
    expect(gameLog(bytes(text))).toEqual({
      away: false,
      runs: ["banned.cfg", "sub/My.cfg", "map.cfg"],
    });
    // Behind a byte order mark, with a vertical tab, right behind a quote, and with the quote open.
    const mark = [0xef, 0xbb, 0xbf];
    expect(gameLog(Uint8Array.of(...mark, ...bytes("exec first.cfg\n"))).runs).toEqual([
      "first.cfg",
    ]);
    expect(gameLog(Uint8Array.of(...mark, ...bytes("logaddress 203.0.113.7\n"))).away).toBe(true);
    expect(
      gameLog(bytes('exec\vtab.cfg\n"exec"plain.cfg\n"exec""quoted.cfg"\nexec "open.cfg\r\n')).runs,
    ).toEqual(["tab.cfg", "plain.cfg", "quoted.cfg", "open.cfg"]);
    // A setting's empty value names no file.
    expect(gameLog(bytes('mapchangecfgfile ""\nservercfgfile " "\nexec\n')).runs).toEqual([]);
  });

  it("leaves an admin password OpsCrew didn't write when it turns RCON off", () => {
    const file = "[ServerSettings]\nRCONEnabled=True\nServerAdminPassword=mine\n";
    const off = setRconFiles(entry("arkserver"), [bytes(file)], { off: RANDOM }, PASSWORD);
    if ("refused" in off) throw new Error(off.refused);
    expect(text(off.files[0]?.bytes)).toBe(file.replace("RCONEnabled=True", "RCONEnabled=False"));
  });

  it("takes a port the game left out at its own default for set, and no other port", () => {
    const conan = (port: number) => {
      const on = text(set(entry("ceserver"), [undefined], { ...ON, port })[0]?.bytes);
      const stored = on.replace(/^RconPort=.*\n/m, "");
      return set(entry("ceserver"), [bytes(stored)], { ...ON, port })[0];
    };
    expect(conan(25575)?.changed).toBe(false);
    expect(conan(27020)?.changed).toBe(true);
    expect(text(conan(27020)?.bytes)).toContain("RconPort=27020\n");
  });

  it("reads a setting the game wrote its own way as the same", () => {
    const own = text(
      set(entry("arkserver"), [bytes("[ServerSettings]\nRCONPort=27020\n")], ON)[0]?.bytes,
    ).replace("RCONEnabled=True", "RCONEnabled=true");
    expect(set(entry("arkserver"), [bytes(own)], ON)[0]?.changed).toBe(false);
  });

  it("starts from BattlEye's active copy's text without losing its other lines", () => {
    const next = set(
      entry("dayzserver"),
      [bytes("RConPassword old\nRestrictRCon 0\nRConPort 1\n")],
      ON,
    );
    expect(text(next[0]?.bytes)).toBe(
      `RConPassword ${PASSWORD}\nRestrictRCon 0\nRConPort 27020\nRConIP 127.0.0.1\n`,
    );
    expect(text(set(entry("dayzserver"), [next[0]?.bytes], "off")[0]?.bytes)).toBe(
      "RestrictRCon 0\n",
    );
  });
});
