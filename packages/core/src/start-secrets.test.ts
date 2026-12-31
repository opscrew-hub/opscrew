import { describe, expect, it } from "vitest";
import { maskStartSecrets, START_SECRET_ARGUMENT } from "./start-secrets";

const value = "Zq3".repeat(11).slice(0, 32);

/** Every form of LinuxGSM's pinned `_default.cfg` files that has a password or a token in it. */
const AFTER_A_SPACE = [
  "-password",
  "-adminpassword",
  "-webpassword",
  "--rcon-password",
  "+rcon.password",
  "+sv_setsteamaccount",
  "-authkey",
  "-gslt",
];
const AFTER_AN_EQUALS_SIGN = [
  "adminpwd",
  "serverpassword",
  "-RconPassword",
  "-ServerPassword",
  "-password",
  "-adminpsw",
  "-PSW",
  "-GSLTToken",
  "-userToken",
  "ApiKey",
  "Server.Password",
  "-ini:Engine:[EpicOnlineServices]:DedicatedServerClientSecret",
];

describe("the secrets among a game's start parameters", () => {
  const forms: [string, (name: string) => string[]][] = [
    ...AFTER_A_SPACE.map((name): [string, () => string[]] => [
      name,
      () => [
        `${name} ${value}`,
        `${name} "${value}"`,
        `${name} '${value}'`,
        `\\"${name}\\" \\"${value}\\"`,
        `["${name}", "${value}"]`,
        `["${name}","${value}"]`,
        `\u001b[33m${name} ${value}`,
        `${name}\n${value}`,
        `1: ${name}\n2: ${value}`,
      ],
    ]),
    ...AFTER_AN_EQUALS_SIGN.map((name): [string, () => string[]] => [
      `${name}=`,
      () => [
        `${name}=${value}`,
        `${name}='${value}'`,
        `${name}=\\"${value}\\"`,
        `"${name}=${value}"`,
        `Map?${name}=${value}?MaxPlayers=8`,
      ],
    ]),
  ];
  it.each(forms)("are masked after %s", (name, texts) => {
    for (const text of texts(name)) {
      const masked = maskStartSecrets(`./game -port 1 ${text} -last y\nnext line`);
      expect(masked, text).not.toContain(value);
      expect(masked, text).toContain("[REDACTED]\nnext line");
      expect(masked, text).toContain("./game -port 1 ");
    }
  });

  it("are no other text", () => {
    for (const line of [
      "LOG: started with -port 16261, a password is set",
      "player no-password joined",
      "a token expired; key: none",
      "-authentication on -passive 1 -tokens 3",
      "2026-12-26 +12 -4 pw",
    ])
      expect(maskStartSecrets(line)).toBe(line);
  });

  it("stay fast to look for in a long line", () => {
    const started = performance.now();
    for (const part of ["-", "a", "-a", "password", "-password=", "+-", "a.", "-token "])
      maskStartSecrets(part.repeat(Math.ceil(262_144 / part.length)));
    expect(performance.now() - started).toBeLessThan(5_000);
  });

  it("are found in a process's arguments", () => {
    const argument = new RegExp(START_SECRET_ARGUMENT, "i");
    expect(argument.exec("-password")?.slice(1)).toEqual(["-", undefined]);
    expect(argument.exec("adminpwd=a=b c")?.slice(1)).toEqual(["", "a=b c"]);
    for (const other of ["-port", "-passwords", "./password.sh", "new -password x"])
      expect(argument.exec(other)).toBeNull();
  });
});
