import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { setArmaReforgerRcon } from "./arma-config";

const LOOPBACK = [127, 0, 0, 1].join(".");
const [OLD, NEW, GAME] = ["old", "new", "game"].map((seed) =>
  fakeSecret("generic-password", `arma-config-${seed}`),
) as [string, string, string];
const CONFIG = `{
    "bindPort": 2001,
    "rcon": {
        "address": "",
        "port" : 19999,
        "password": "${OLD}",
        "permission": "admin",
        "maxClients": 16
    },
    "game": { "password": "${GAME}", "admins" : [], "ratio": 1.50 }
}
`;
const SETTINGS = { address: LOOPBACK, port: 19998, password: NEW, permission: "monitor" } as const;
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (patch: ReturnType<typeof setArmaReforgerRcon>) =>
  patch && new TextDecoder("utf-8", { ignoreBOM: true }).decode(patch.bytes);

describe("Arma Reforger's RCON settings in its config (feature 091)", () => {
  it("sets the four fields and keeps every other byte, then finds nothing left to change", () => {
    const wanted = CONFIG.replace('"address": ""', `"address": "${LOOPBACK}"`)
      .replace("19999", "19998")
      .replace(OLD, NEW)
      .replace('"admin"', '"monitor"');
    const patch = setArmaReforgerRcon(bytes(CONFIG), SETTINGS);
    expect(patch?.changed).toBe(true);
    expect(text(patch)).toBe(wanted);
    expect(setArmaReforgerRcon(bytes(wanted), SETTINGS)).toEqual({
      changed: false,
      bytes: bytes(wanted),
    });
  });

  it("adds the fields an rcon object lacks, and keeps a byte order mark", () => {
    const patch = setArmaReforgerRcon(bytes('\uFEFF{"rcon": {}, "game": {}}'), SETTINGS);
    expect(text(patch)).toBe(
      `\uFEFF{"rcon": {"address": "${LOOPBACK}", "port": 19998, "password": "${NEW}", "permission": "monitor"}, "game": {}}`,
    );
  });

  it("empties the password to turn RCON off, and changes nothing without one", () => {
    const off = setArmaReforgerRcon(bytes(CONFIG), "off");
    expect(off?.changed).toBe(true);
    expect(text(off)).toBe(CONFIG.replace(OLD, ""));
    for (const config of [CONFIG.replace(OLD, ""), '{"rcon": {}}', "{}"]) {
      expect(setArmaReforgerRcon(bytes(config), "off")).toEqual({
        changed: false,
        bytes: bytes(config),
      });
    }
  });

  it("refuses a config it can't change safely", () => {
    for (const config of [
      "",
      "{",
      '{"game": {}}',
      '{"rcon": []}',
      '{"rcon": {}, "rcon": {}}',
      '{"rcon": {"password": "", "password": ""}}',
      '{"rcon": {} /* a comment */}',
    ]) {
      expect(setArmaReforgerRcon(bytes(config), SETTINGS), config).toBeUndefined();
    }
    expect(setArmaReforgerRcon(bytes("{"), "off")).toBeUndefined();
  });

  it("matches feature 089's JSON adapter on repeated keys outside rcon, deep nesting, and non-string off cases (finding 12)", () => {
    // Repeated key outside /rcon (e.g. inside game) is allowed.
    const dupOutside = `{"game": {"k": 1, "k": 2}, "rcon": {"address": "", "port": 19999, "password": "${OLD}", "permission": "admin"}}`;
    const patched = setArmaReforgerRcon(bytes(dupOutside), SETTINGS);
    expect(patched?.changed).toBe(true);
    expect(text(patched)).toContain(`"password": "${NEW}"`);

    // More than 64 levels of nesting outside /rcon (up to JSON adapter's 200) is allowed.
    const deep = `{"game": ${"[".repeat(80)}1${"]".repeat(80)}, "rcon": {"address": "", "port": 19999, "password": "${OLD}", "permission": "admin"}}`;
    expect(setArmaReforgerRcon(bytes(deep), SETTINGS)?.changed).toBe(true);

    // Turning RCON off when rcon is null/array or password isn't a string means nothing to change.
    for (const config of ['{"rcon": null}', '{"rcon": []}', '{"rcon": {"password": 123}}']) {
      expect(setArmaReforgerRcon(bytes(config), "off"), config).toEqual({
        changed: false,
        bytes: bytes(config),
      });
    }
  });
});
