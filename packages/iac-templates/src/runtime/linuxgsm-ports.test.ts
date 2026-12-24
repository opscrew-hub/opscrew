import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret, materializeFixture } from "@opscrew/core/testing";
import { GAME_CONFIG_FORMAT_EXTENSIONS } from "@opscrew/plan-schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderLinuxGsmPortsHelper } from "./linuxgsm-ports";

const FIXTURES_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "__fixtures__",
  "linuxgsm-ports",
);

const FAKE_SECRETS = [
  fakeSecret("generic-password", "rcon"),
  fakeSecret("generic-password", "game"),
  fakeSecret("generic-password", "admin"),
  fakeSecret("generic-password", "mc-rcon"),
];

interface HelperRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

describe("renderLinuxGsmPortsHelper", () => {
  let workDir: string;
  let helperPath: string;

  beforeAll(() => {
    workDir = mkdtempSync(join(tmpdir(), "opscrew-linuxgsm-ports-"));
    const { script } = renderLinuxGsmPortsHelper();
    // Installed without an extension on servers (/usr/local/libexec/opscrew-linuxgsm-ports-<app>).
    helperPath = join(workDir, "opscrew-linuxgsm-ports-test");
    writeFileSync(helperPath, script, "utf8");
  });

  afterAll(() => {
    rmSync(workDir, { recursive: true, force: true });
  });

  function runHelper(dataRoot: string, stdin: unknown): HelperRun {
    const input = typeof stdin === "string" ? stdin : `${JSON.stringify(stdin)}\n`;
    const res = spawnSync(process.execPath, [helperPath, dataRoot], {
      input,
      encoding: "utf8",
      timeout: 15_000,
    });
    const out = { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
    for (const secret of FAKE_SECRETS) {
      expect(out.stdout).not.toContain(secret);
      expect(out.stderr).not.toContain(secret);
    }
    return out;
  }

  async function makeServerFiles(): Promise<{ root: string; serverfiles: string }> {
    const root = mkdtempSync(join(workDir, "case-"));
    const serverfiles = join(root, "serverfiles");
    await materializeFixture(FIXTURES_DIR, serverfiles);
    return { root, serverfiles };
  }

  it("returns deterministic script bytes and matching SHA-256 that passes node --check", () => {
    const first = renderLinuxGsmPortsHelper();
    const second = renderLinuxGsmPortsHelper();
    expect(first.script).toBe(second.script);
    expect(first.sha256).toBe(second.sha256);
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(first.sha256).toBe(sha256Hex(first.script));

    const check = spawnSync(process.execPath, ["--check", helperPath], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(check.status, check.stderr).toBe(0);
  });

  describe("check mode", () => {
    it("reports only differing targets by file and pointer, never returning any file value", async () => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, {
        mode: "check",
        targets: [
          { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/publicPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/a2s/port", value: 17777 },
          {
            file: "server.properties",
            format: "properties",
            pointer: "/server-port",
            value: 25575,
          },
          { file: "server.properties", format: "properties", pointer: "/rcon.port", value: 25575 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe("");
      const parsed = JSON.parse(res.stdout);
      expect(parsed).toEqual({
        ok: true,
        mode: "check",
        differing: [
          { file: "armarserver_config.json", pointer: "/bindPort" },
          { file: "armarserver_config.json", pointer: "/publicPort" },
          { file: "server.properties", pointer: "/server-port" },
        ],
      });
      // Never returns any value read from the files (2001, 17777, 25565, 25575, secrets).
      expect(res.stdout).not.toContain("2001");
      expect(res.stdout).not.toContain("17777");
      expect(res.stdout).not.toContain("25565");
      expect(res.stdout).not.toContain("25575");
    });

    it("returns an empty differing list when all targets already match", async () => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, {
        mode: "check",
        targets: [
          { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2001 },
          { file: "armarserver_config.json", format: "json", pointer: "/a2s/port", value: 17777 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        mode: "check",
        differing: [],
      });
    });
  });

  describe("write mode", () => {
    it("round-trips Arma Reforger JSON keeping 4-space indents, fake secrets, and every other byte", async () => {
      const { serverfiles } = await makeServerFiles();
      const configPath = join(serverfiles, "armarserver_config.json");
      const beforeBuf = readFileSync(configPath);
      const before = beforeBuf.toString("utf8");

      const res = runHelper(serverfiles, {
        mode: "write",
        targets: [
          { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/publicPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/a2s/port", value: 17787 },
          { file: "armarserver_config.json", format: "json", pointer: "/rcon/port", value: 19999 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        mode: "write",
        changed: [
          { file: "armarserver_config.json", pointer: "/bindPort" },
          { file: "armarserver_config.json", pointer: "/publicPort" },
          { file: "armarserver_config.json", pointer: "/a2s/port" },
        ],
      });

      const afterBuf = readFileSync(configPath);
      const expectedBuf = Buffer.from(
        before
          .replace('"bindPort": 2001', '"bindPort": 2011')
          .replace('"publicPort": 2001', '"publicPort": 2011')
          .replace('"port": 17777', '"port": 17787'),
        "utf8",
      );
      expect(afterBuf.equals(expectedBuf)).toBe(true);
      const after = afterBuf.toString("utf8");
      expect(after).toContain(fakeSecret("generic-password", "rcon"));
      expect(after).toContain(fakeSecret("generic-password", "game"));
      expect(after).toContain(fakeSecret("generic-password", "admin"));

      // Subsequent check reports nothing differing.
      const checkAfter = runHelper(serverfiles, {
        mode: "check",
        targets: [
          { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/publicPort", value: 2011 },
          { file: "armarserver_config.json", format: "json", pointer: "/a2s/port", value: 17787 },
          { file: "armarserver_config.json", format: "json", pointer: "/rcon/port", value: 19999 },
        ],
      });
      expect(checkAfter.status, checkAfter.stderr).toBe(0);
      expect(JSON.parse(checkAfter.stdout).differing).toEqual([]);
    });

    it("round-trips Minecraft server.properties keeping ! comments, no final newline, fake secrets, and every other byte", async () => {
      const { serverfiles } = await makeServerFiles();
      const propsPath = join(serverfiles, "server.properties");
      const beforeBuf = readFileSync(propsPath);
      const before = beforeBuf.toString("utf8");
      expect(before.endsWith("\n")).toBe(false);

      const res = runHelper(serverfiles, {
        mode: "write",
        targets: [
          {
            file: "server.properties",
            format: "properties",
            pointer: "/server-port",
            value: 25575,
          },
          { file: "server.properties", format: "properties", pointer: "/query.port", value: 25575 },
          { file: "server.properties", format: "properties", pointer: "/rcon.port", value: 25585 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(res.stderr).toBe("");
      expect(JSON.parse(res.stdout)).toEqual({
        ok: true,
        mode: "write",
        changed: [
          { file: "server.properties", pointer: "/server-port" },
          { file: "server.properties", pointer: "/query.port" },
          { file: "server.properties", pointer: "/rcon.port" },
        ],
      });

      const afterBuf = readFileSync(propsPath);
      const expectedBuf = Buffer.from(
        before
          .replace("server-port=25565", "server-port=25575")
          .replace("query.port : 25565", "query.port : 25575")
          .replace("rcon.port=25575", "rcon.port=25585"),
        "utf8",
      );
      expect(afterBuf.equals(expectedBuf)).toBe(true);
      const after = afterBuf.toString("utf8");
      expect(after.endsWith("\n")).toBe(false);
      expect(after).toContain("! Written by hand for the OpsCrew tests");
      expect(after).toContain(fakeSecret("generic-password", "mc-rcon"));
    });

    it("supports ini and keyvalue formats as well", async () => {
      const { serverfiles } = await makeServerFiles();
      const iniBefore = "; comment\n[Server]\nPort=7777\nQueryPort=27015\n";
      const kvBefore = "# comment\ngame_port=8211\n";
      writeFileSync(join(serverfiles, "game.ini"), iniBefore, "utf8");
      writeFileSync(join(serverfiles, "custom.txt"), kvBefore, "utf8");

      const res = runHelper(serverfiles, {
        mode: "write",
        targets: [
          { file: "game.ini", format: "ini", pointer: "/Server/Port", value: 7787 },
          { file: "custom.txt", format: "keyvalue", pointer: "/game_port", value: 8221 },
        ],
      });
      expect(res.status, res.stderr).toBe(0);
      expect(readFileSync(join(serverfiles, "game.ini"), "utf8")).toBe(
        "; comment\n[Server]\nPort=7787\nQueryPort=27015\n",
      );
      expect(readFileSync(join(serverfiles, "custom.txt"), "utf8")).toBe(
        "# comment\ngame_port=8221\n",
      );
    });
  });

  it("takes each of its formats with exactly plan-schema's extensions", async () => {
    const { serverfiles } = await makeServerFiles();
    for (const format of ["json", "ini", "properties", "keyvalue"] as const) {
      for (const extension of [...new Set(Object.values(GAME_CONFIG_FORMAT_EXTENSIONS).flat())]) {
        const target = { file: `absent${extension}`, format, pointer: "/port", value: 2466 };
        const res = runHelper(serverfiles, { mode: "check", targets: [target] });
        // An extension that fits goes on to the file, which isn't there.
        const fits = GAME_CONFIG_FORMAT_EXTENSIONS[format].includes(extension);
        expect(JSON.parse(res.stderr).code, `${format} ${extension}`).toBe(
          fits ? "missing-file" : "bad-request",
        );
      }
    }
  });

  describe("refusals", () => {
    it.each([
      ["path escaping serverfiles with ..", "../outside.json", "json", "/bindPort"],
      ["absolute POSIX path", "/etc/passwd.json", "json", "/bindPort"],
      ["path through lgsm", "lgsm/config.json", "json", "/bindPort"],
      ["path through config-lgsm", "config-lgsm/vhserver/vhserver.cfg", "ini", "/port"],
      ["path naming secrets-*", "secrets-game.cfg", "ini", "/port"],
      ["nested secrets-* file", "sub/secrets-app.json", "json", "/port"],
      ["path through secrets-* folder", "secrets-dir/game.json", "json", "/bindPort"],
      ["path through dot-prefixed folder", ".hidden/game.json", "json", "/bindPort"],
      ["path with backslash", "sub\\armarserver_config.json", "json", "/bindPort"],
    ])("refuses %s", async (_label, file, format, pointer) => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, {
        mode: "check",
        targets: [{ file, format, pointer, value: 2466 }],
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout).toBe("");
      const err = JSON.parse(res.stderr);
      expect(err.ok).toBe(false);
    });

    it("refuses a path through a symlink directory in check and write modes without modifying the outside file", async () => {
      const { root, serverfiles } = await makeServerFiles();
      const outside = join(root, "outside");
      mkdirSync(outside, { recursive: true });
      const outsideFile = join(outside, "linked.json");
      const original = Buffer.from('{"bindPort": 2001}\n', "utf8");
      writeFileSync(outsideFile, original);
      symlinkSync(outside, join(serverfiles, "linked-dir"), "junction");

      for (const mode of ["check", "write"] as const) {
        const res = runHelper(serverfiles, {
          mode,
          targets: [
            { file: "linked-dir/linked.json", format: "json", pointer: "/bindPort", value: 2011 },
          ],
        });
        expect(res.status).not.toBe(0);
        expect(res.stdout).toBe("");
        const err = JSON.parse(res.stderr);
        expect(err.ok).toBe(false);
        expect(err.code).toBe("path-escape");
      }
      expect(readFileSync(outsideFile).equals(original)).toBe(true);
    });

    it.skipIf(process.platform === "win32")(
      "refuses a symlinked target file in check and write modes (not on Windows: file symlinks need admin)",
      async () => {
        const { root, serverfiles } = await makeServerFiles();
        const outsideFile = join(root, "real.json");
        const original = Buffer.from('{"bindPort": 2001}\n', "utf8");
        writeFileSync(outsideFile, original);
        symlinkSync(outsideFile, join(serverfiles, "linked-file.json"));

        for (const mode of ["check", "write"] as const) {
          const res = runHelper(serverfiles, {
            mode,
            targets: [
              { file: "linked-file.json", format: "json", pointer: "/bindPort", value: 2011 },
            ],
          });
          expect(res.status).not.toBe(0);
          expect(res.stdout).toBe("");
          const err = JSON.parse(res.stderr);
          expect(err.ok).toBe(false);
          expect(err.code).toBe("not-regular-file");
        }
        expect(readFileSync(outsideFile).equals(original)).toBe(true);
      },
    );

    it.each([
      ["below 1024", 1023],
      ["port 80", 80],
      ["port 0", 0],
      ["negative", -1],
      ["above 65535", 65536],
      ["non-integer float", 2456.5],
      ["string value", "2456"],
      ["null value", null],
    ])("refuses invalid port value (%s)", async (_label, value) => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, {
        mode: "check",
        targets: [{ file: "armarserver_config.json", format: "json", pointer: "/bindPort", value }],
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout).toBe("");
      const err = JSON.parse(res.stderr);
      expect(err.ok).toBe(false);
    });

    it.each([
      [
        "invalid mode",
        {
          mode: "delete",
          targets: [
            { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
          ],
        },
      ],
      ["empty targets", { mode: "check", targets: [] }],
      [
        "invalid format",
        {
          mode: "check",
          targets: [
            { file: "armarserver_config.json", format: "yaml", pointer: "/bindPort", value: 2011 },
          ],
        },
      ],
      [
        "mismatched format extension",
        {
          mode: "check",
          targets: [
            { file: "server.properties", format: "json", pointer: "/server-port", value: 25575 },
          ],
        },
      ],
      [
        "invalid pointer without leading slash",
        {
          mode: "check",
          targets: [
            { file: "armarserver_config.json", format: "json", pointer: "bindPort", value: 2011 },
          ],
        },
      ],
      [
        "invalid pointer escape",
        {
          mode: "check",
          targets: [
            {
              file: "armarserver_config.json",
              format: "json",
              pointer: "/bind~2Port",
              value: 2011,
            },
          ],
        },
      ],
      [
        "duplicate file+pointer",
        {
          mode: "check",
          targets: [
            { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
            { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2012 },
          ],
        },
      ],
      [
        "extra keys on target object",
        {
          mode: "check",
          targets: [
            {
              file: "armarserver_config.json",
              format: "json",
              pointer: "/bindPort",
              value: 2011,
              extra: true,
            },
          ],
        },
      ],
    ])("refuses %s", async (_label, payload) => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, payload);
      expect(res.status).not.toBe(0);
      expect(res.stdout).toBe("");
      const err = JSON.parse(res.stderr);
      expect(err.ok).toBe(false);
    });

    it("refuses non-JSON stdin and oversize stdin (>64 KiB)", async () => {
      const { serverfiles } = await makeServerFiles();
      const badJson = runHelper(serverfiles, "{not-valid-json");
      expect(badJson.status).not.toBe(0);
      expect(badJson.stdout).toBe("");
      expect(JSON.parse(badJson.stderr).code).toBe("bad-request");

      const oversize = runHelper(serverfiles, " ".repeat(65_537));
      expect(oversize.status).not.toBe(0);
      expect(oversize.stdout).toBe("");
      expect(JSON.parse(oversize.stderr).code).toBe("bad-request");
    });

    it("never leaks fake secrets when fixtures are corrupted in check or write mode", async () => {
      const { serverfiles } = await makeServerFiles();
      const armaPath = join(serverfiles, "armarserver_config.json");
      const propsPath = join(serverfiles, "server.properties");

      // Corrupt JSON right next to the fake rcon.password secret.
      const brokenArma = readFileSync(armaPath, "utf8").replace(
        '"password": "',
        '"password": { "broken", "',
      );
      writeFileSync(armaPath, brokenArma, "utf8");

      // Corrupt rcon.port to a non-integer while fake rcon.password remains adjacent.
      const brokenProps = readFileSync(propsPath, "utf8").replace(
        "rcon.port=25575",
        "rcon.port=not-a-port",
      );
      writeFileSync(propsPath, brokenProps, "utf8");

      for (const mode of ["check", "write"] as const) {
        const armaRes = runHelper(serverfiles, {
          mode,
          targets: [
            { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
          ],
        });
        expect(armaRes.status).not.toBe(0);
        expect(armaRes.stdout).toBe("");
        const armaErr = JSON.parse(armaRes.stderr);
        expect(armaErr.ok).toBe(false);
        expect(armaErr.code).toBe("unsupported-content");
        expect(armaErr.file).toBe("armarserver_config.json");
        expect(armaErr.pointer).toBe("/bindPort");

        const propsRes = runHelper(serverfiles, {
          mode,
          targets: [
            {
              file: "server.properties",
              format: "properties",
              pointer: "/rcon.port",
              value: 25585,
            },
          ],
        });
        expect(propsRes.status).not.toBe(0);
        expect(propsRes.stdout).toBe("");
        const propsErr = JSON.parse(propsRes.stderr);
        expect(propsErr.ok).toBe(false);
        expect(propsErr.code).toBe("invalid");
        expect(propsErr.file).toBe("server.properties");
        expect(propsErr.pointer).toBe("/rcon.port");
      }
    });

    it("fails cleanly naming the file and pointer when a file is missing", async () => {
      const { serverfiles } = await makeServerFiles();
      const res = runHelper(serverfiles, {
        mode: "check",
        targets: [{ file: "missing.json", format: "json", pointer: "/bindPort", value: 2011 }],
      });
      expect(res.status).not.toBe(0);
      expect(res.stdout).toBe("");
      const err = JSON.parse(res.stderr);
      expect(err.ok).toBe(false);
      expect(err.code).toBe("missing-file");
      expect(err.file).toBe("missing.json");
      expect(err.pointer).toBe("/bindPort");
      expect(err.error).toContain("missing.json");
      expect(err.error).toContain("/bindPort");
    });

    it("fails cleanly naming the file and pointer when a field is missing in check or write mode", async () => {
      const { serverfiles } = await makeServerFiles();
      const configPath = join(serverfiles, "armarserver_config.json");
      const before = readFileSync(configPath, "utf8");

      for (const mode of ["check", "write"] as const) {
        const res = runHelper(serverfiles, {
          mode,
          targets: [
            { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
            {
              file: "armarserver_config.json",
              format: "json",
              pointer: "/a2s/missingPort",
              value: 17787,
            },
          ],
        });
        expect(res.status).not.toBe(0);
        expect(res.stdout).toBe("");
        const err = JSON.parse(res.stderr);
        expect(err.ok).toBe(false);
        expect(err.code).toBe("missing-field");
        expect(err.file).toBe("armarserver_config.json");
        expect(err.pointer).toBe("/a2s/missingPort");
        expect(err.error).toContain("armarserver_config.json");
        expect(err.error).toContain("/a2s/missingPort");
      }

      // Neither check nor write modified the file when a field was missing.
      expect(readFileSync(configPath, "utf8")).toBe(before);
    });
  });
});
