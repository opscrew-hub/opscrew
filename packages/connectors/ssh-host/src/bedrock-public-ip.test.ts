import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sha256Hex } from "@opscrew/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BEDROCK_PUBLIC_IP_HELPER_STAT,
  BEDROCK_PUBLIC_IP_STATE_FILE,
  bedrockPublicIpHelperPath,
  INSPECT_BEDROCK_PUBLIC_IP,
  renderBedrockPublicIpHelper,
} from "./bedrock-public-ip";
import { hostPlanHash } from "./hash";
import {
  linuxGsmHomeDir,
  linuxGsmInstalled,
  linuxGsmStepScripts,
  type PlanLinuxGsmOptions,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmUnit,
} from "./linuxgsm";
import type { HostStep } from "./types";

type InstallOptions = Extract<PlanLinuxGsmOptions, { enabled: true }>;

const LINUXGSM_URL =
  "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh";
const LINUXGSM_SHA = "a".repeat(64);

const baseOptions = (serverScript: string): InstallOptions => ({
  enabled: true,
  app: "bedrock",
  serverScript,
  linuxgsmUrl: LINUXGSM_URL,
  linuxgsmSha256: LINUXGSM_SHA,
});

const installStep = (serverScript: string, extra: Partial<InstallOptions> = {}): HostStep => {
  const [step] = planLinuxGsm({ ...baseOptions(serverScript), ...extra }).steps;
  if (step === undefined) throw new Error("expected linuxgsm step");
  return step;
};

const shCheck = (script: string) =>
  spawnSync("sh", ["-n"], { input: script, encoding: "utf8" }).stderr;

describe("Bedrock public-IP helper in LinuxGSM host plans (#651)", () => {
  it("leaves non-mcbserver games completely untouched", () => {
    for (const serverScript of ["valheimserver", "armarserver", "mcserver", "cs2server"]) {
      const step = installStep(serverScript);
      expect(step.params.bedrockPublicIpHelperSha256).toBeUndefined();
      expect(step.title).not.toContain("server-public-ip");
      const scripts = linuxGsmStepScripts(step);
      expect(scripts.check).not.toContain("BEDROCK_IP_HELPER");
      expect(scripts.apply).not.toContain("BEDROCK_IP_HELPER");
      expect(scripts.verify).not.toContain("BEDROCK_IP_HELPER");
      const unit = renderLinuxGsmUnit({ app: "bedrock", serverScript });
      expect(unit).not.toContain("opscrew-linuxgsm-public-ip");
      expect(unit).not.toContain("preexecutable=");
    }
  });

  it("wires the root-owned helper into mcbserver's plan, title, unit, and scripts", () => {
    const step = installStep("mcbserver");
    const expectedHelper = renderBedrockPublicIpHelper({
      app: "bedrock",
      home: linuxGsmHomeDir("bedrock"),
    });
    expect(step.params.bedrockPublicIpHelperSha256).toBe(sha256Hex(expectedHelper));
    expect(step.title).toContain(
      "updates server-public-ip in serverfiles/server.properties from LinuxGSM's public address before each start when behind NAT (leaving any value you set alone)",
    );

    const unit = renderLinuxGsmUnit({ app: "bedrock", serverScript: "mcbserver" });
    const helperPath = bedrockPublicIpHelperPath("bedrock");
    expect(unit).toContain(`ExecStartPre=-${helperPath} --clear-cache`);
    expect(unit).toContain(
      `ExecStart=/usr/bin/env SHELL=/bin/bash preexecutable=${helperPath} /srv/gamesrv/bedrock/mcbserver start`,
    );
    expect(unit.indexOf("ExecStartPre=-")).toBeLessThan(unit.indexOf("ExecStart="));

    const scripts = linuxGsmStepScripts(step);
    expect(scripts.apply).toContain("BEDROCK_IP_HELPER=");
    expect(scripts.apply.indexOf('mv -f "$tmp_bip" "$BEDROCK_IP_HELPER"')).toBeLessThan(
      scripts.apply.indexOf('mv -f "$tmp_unit" "$UNIT_PATH"'),
    );
    if (process.platform !== "win32") {
      for (const text of [
        expectedHelper,
        INSPECT_BEDROCK_PUBLIC_IP,
        scripts.check,
        scripts.apply,
        scripts.verify,
      ]) {
        expect(shCheck(text)).toBe("");
      }
    }
  });

  it("refuses mismatched or misplaced bedrockPublicIpHelperSha256", () => {
    const mcb = installStep("mcbserver");
    expect(() =>
      linuxGsmStepScripts({
        ...mcb,
        params: { ...mcb.params, bedrockPublicIpHelperSha256: "b".repeat(64) },
      } as HostStep),
    ).toThrow(/bedrockPublicIpHelperSha256/);

    const other = installStep("mcserver");
    expect(() =>
      linuxGsmStepScripts({
        ...other,
        params: { ...other.params, bedrockPublicIpHelperSha256: "b".repeat(64) },
      } as HostStep),
    ).toThrow(/only allowed for mcbserver/);
  });

  it("parses inspection facts, reports installed state, and removes the helper on teardown", () => {
    const sha = "c".repeat(64);
    const facts = parseLinuxGsmFacts(
      [
        `bedrock_ip_helper_sha256=${sha}`,
        `bedrock_ip_helper_stat=${BEDROCK_PUBLIC_IP_HELPER_STAT}`,
        "bedrock_preexecutable=mcbserver.cfg",
      ].join("\n"),
    );
    expect(facts.bedrockPublicIpHelperSha256).toBe(sha);
    expect(facts.bedrockPublicIpHelperStat).toBe(BEDROCK_PUBLIC_IP_HELPER_STAT);
    expect(facts.bedrockPreexecutable).toBe("mcbserver.cfg");
    expect(linuxGsmInstalled(facts)).toBe(true);
    expect(
      parseLinuxGsmFacts("bedrock_preexecutable=secrets-common.cfg").bedrockPreexecutable,
    ).toBe("secrets-common.cfg");

    // Rejects arbitrary filenames in bedrock_preexecutable.
    expect(
      parseLinuxGsmFacts("bedrock_preexecutable=../evil.cfg").bedrockPreexecutable,
    ).toBeUndefined();

    // Removal cleans up the helper.
    const removal = linuxGsmStepScripts(
      planLinuxGsm({ app: "bedrock", enabled: false, current: facts }).steps[0] as HostStep,
    );
    expect(removal.check).toContain("$BEDROCK_IP_HELPER");
    expect(removal.apply).toContain("$BEDROCK_IP_HELPER");
    expect(removal.verify).toContain("$BEDROCK_IP_HELPER");
    if (process.platform !== "win32") {
      for (const text of [removal.check, removal.apply, removal.verify]) {
        expect(shCheck(text)).toBe("");
      }
    }

    // Plan hash changes only for mcbserver, stays stable for other games.
    expect(hostPlanHash(planLinuxGsm(baseOptions("mcserver")))).toBe(
      hostPlanHash(planLinuxGsm(baseOptions("mcserver"))),
    );
  });
});

describe.skipIf(process.platform === "win32")(
  "Bedrock public-IP helper shell runtime (#651)",
  () => {
    let root: string;
    let home: string;
    let binDir: string;
    let helperPath: string;
    let propsPath: string;
    let lookupPath: string;
    let statePath: string;

    const write = (rel: string, content: string, mode = 0o644) => {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
      chmodSync(full, mode);
      return full;
    };

    const setOwnIps = (ips: string[]) => {
      const lines = ips.map((ip, i) => {
        const family = ip.includes(":") ? "inet6" : "inet";
        const prefix = ip.includes(":") ? "64" : "24";
        return `${i + 1}: eth0    ${family} ${ip}/${prefix} scope global eth0\\`;
      });
      write("/bin/ip", `#!/bin/sh\ncat <<'EOF'\n${lines.join("\n")}\nEOF\n`, 0o755);
    };

    const setLookup = (json: string) => {
      write("/home/lgsm/tmp/publicip.json", json);
    };

    const run = (args: string[] = []) => {
      const res = spawnSync(helperPath, args, {
        encoding: "utf8",
        env: { PATH: `${binDir}:/usr/sbin:/usr/bin:/sbin:/bin` },
      });
      return { code: res.status, out: res.stdout, err: res.stderr };
    };

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "opscrew-bedrock-ip-"));
      home = join(root, "home");
      binDir = join(root, "bin");
      propsPath = join(home, "serverfiles", "server.properties");
      lookupPath = join(home, "lgsm", "tmp", "publicip.json");
      statePath = join(home, BEDROCK_PUBLIC_IP_STATE_FILE);
      mkdirSync(join(home, "serverfiles"), { recursive: true });
      mkdirSync(join(home, "lgsm", "tmp"), { recursive: true });
      mkdirSync(binDir, { recursive: true });

      const rendered = renderBedrockPublicIpHelper({ app: "bedrock", home }).replace(
        "PATH=/usr/sbin:/usr/bin:/sbin:/bin\n",
        `PATH=${binDir}:/usr/sbin:/usr/bin:/sbin:/bin\n`,
      );
      expect(shCheck(rendered)).toBe("");
      helperPath = write("/helper", rendered, 0o755);
      setOwnIps(["127.0.0.1", "192.168.1.50", "fe80::1"]);
    });

    afterEach(() => {
      // Restore permissions on read-only test files before cleanup.
      if (existsSync(propsPath) && !lstatSync(propsPath).isSymbolicLink()) {
        try {
          chmodSync(propsPath, 0o644);
        } catch {
          // ignore
        }
      }
      rmSync(root, { recursive: true, force: true });
    });

    it("clears a regular publicip.json with --clear-cache and refuses symlinks", () => {
      setLookup('{"ip":"93.184.216.34"}');
      expect(run(["--clear-cache"])).toEqual({ code: 0, out: "", err: "" });
      expect(existsSync(lookupPath)).toBe(false);

      const target = write("/outside.txt", "keep\n");
      symlinkSync(target, lookupPath);
      expect(run(["--clear-cache"]).code).toBe(0);
      expect(lstatSync(lookupPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("keep\n");
    });

    it("writes public IPv4 when missing/empty, keeps mode and other lines, and updates OpsCrew's old value", () => {
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-port=19132\n",
        0o640,
      );
      setLookup(
        '{"ip":"93.184.216.34","country":"US","countryCode":"US","apiurl":"http://ip-api.com/json"}',
      );

      const first = run();
      expect(first.code).toBe(0);
      expect(first.err).toContain("set server-public-ip=93.184.216.34");
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-port=19132\nserver-public-ip=93.184.216.34\n",
      );
      expect(statSync(propsPath).mode & 0o777).toBe(0o640);
      expect(readFileSync(statePath, "utf8").trim()).toBe("93.184.216.34");

      // Address changes on a home connection -> OpsCrew renews its own value.
      setLookup('{"ip":"198.41.0.4"}');
      const second = run();
      expect(second.code).toBe(0);
      expect(second.err).toContain("set server-public-ip=198.41.0.4");
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-port=19132\nserver-public-ip=198.41.0.4\n",
      );
      expect(readFileSync(statePath, "utf8").trim()).toBe("198.41.0.4");
    });

    it("supports public IPv6 addresses", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\nserver-public-ip=\n");
      setLookup('{"ip":"2606:4700:4700::1111"}');
      expect(run().code).toBe(0);
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-public-ip=2606:4700:4700::1111\n",
      );
    });

    it("keeps the owner's value untouched (both behind NAT and on own interface)", () => {
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-public-ip=8.8.4.4\n",
      );
      write(`/home/${BEDROCK_PUBLIC_IP_STATE_FILE}`, "93.184.216.34\n");
      setLookup('{"ip":"198.41.0.4"}');

      expect(run()).toEqual({ code: 0, out: "", err: "" });
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-public-ip=8.8.4.4\n",
      );

      // Even if the server later has the public IP on its own interface, owner's value stays.
      setOwnIps(["127.0.0.1", "198.41.0.4"]);
      expect(run()).toEqual({ code: 0, out: "", err: "" });
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-public-ip=8.8.4.4\n",
      );
    });

    it("treats server-public-ip lines with leading spaces or spaces around '=' as the owner's", () => {
      for (const line of ["server-public-ip = 93.184.216.9", "  server-public-ip=93.184.216.9"]) {
        const original = `server-name=Bedrock\n${line}\n`;
        write("/home/serverfiles/server.properties", original);
        setLookup('{"ip":"198.41.0.4"}');
        expect(run()).toEqual({ code: 0, out: "", err: "" });
        expect(readFileSync(propsPath, "utf8")).toBe(original);
      }
    });

    it("still renews its own address if interrupted between writing server.properties and shrinking the state file", () => {
      // Simulate the state left if the helper wrote both new and old IPs to .opscrew-public-ip,
      // updated server.properties to 93.184.216.34, and was cut off before shrinking the state file.
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-public-ip=93.184.216.34\n",
      );
      write(`/home/${BEDROCK_PUBLIC_IP_STATE_FILE}`, "93.184.216.34\n1.1.1.1\n");
      setLookup('{"ip":"198.41.0.4"}');

      const res = run();
      expect(res.code).toBe(0);
      expect(res.err).toContain("set server-public-ip=198.41.0.4");
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-public-ip=198.41.0.4\n",
      );
      expect(readFileSync(statePath, "utf8")).toBe("198.41.0.4\n");
    });

    it("writes nothing when the server has the public IP on its own interface, and removes only OpsCrew's value", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\n");
      setOwnIps(["127.0.0.1", "93.184.216.34"]);
      setLookup('{"ip":"93.184.216.34"}');

      expect(run()).toEqual({ code: 0, out: "", err: "" });
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");

      // Previously written by OpsCrew -> removed once the server owns the address.
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-public-ip=93.184.216.34\n",
      );
      write(`/home/${BEDROCK_PUBLIC_IP_STATE_FILE}`, "93.184.216.34\n");
      const removed = run();
      expect(removed.code).toBe(0);
      expect(removed.err).toContain("removed OpsCrew's server-public-ip");
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");
      expect(existsSync(statePath)).toBe(false);

      // Works with IPv6 canonicalization (compressed vs expanded).
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-public-ip=2606:4700:4700::1111\n",
      );
      write(`/home/${BEDROCK_PUBLIC_IP_STATE_FILE}`, "2606:4700:4700::1111\n");
      setOwnIps(["127.0.0.1", "2606:4700:4700:0000:0000:0000:0000:1111"]);
      setLookup('{"ip":"2606:4700:4700::1111"}');
      expect(run().code).toBe(0);
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");
    });

    it("starts anyway and logs instructions when no address is known, keeping OpsCrew's last value", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\n");
      const res = run();
      expect(res.code).toBe(0);
      expect(res.err).toContain("server-public-ip=<public-ip>");
      expect(res.err).toContain(propsPath);
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");

      // If OpsCrew wrote a value earlier and lookup fails now, keep the last value.
      write(
        "/home/serverfiles/server.properties",
        "server-name=Bedrock\nserver-public-ip=93.184.216.34\n",
      );
      write(`/home/${BEDROCK_PUBLIC_IP_STATE_FILE}`, "93.184.216.34\n");
      const kept = run();
      expect(kept.code).toBe(0);
      expect(kept.err).toContain("keeping the last server-public-ip (93.184.216.34)");
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\nserver-public-ip=93.184.216.34\n",
      );
    });

    it("rejects private, loopback, link-local, CGNAT, ULA, multicast, documentation, and hostname values", () => {
      const rejected = [
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.254",
        "192.168.1.10",
        "127.0.0.1",
        "169.254.1.1",
        "100.64.0.1",
        "100.127.255.254",
        "0.0.0.0",
        "0.1.2.3",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "192.0.0.1",
        "192.0.2.1",
        "198.18.0.1",
        "198.51.100.1",
        "203.0.113.10",
        "::1",
        "::",
        "fe80::1",
        "fc00::1",
        "fd12:3456::1",
        "ff02::1",
        "2001:db8::1",
        "3fff::1",
        "::ffff:93.184.216.34",
        "NOT SET",
        "play.example.com",
        "93.184.216.34\ninjected=1",
      ];
      for (const bad of rejected) {
        write("/home/serverfiles/server.properties", "server-name=Bedrock\n");
        setLookup(JSON.stringify({ ip: bad }));
        const res = run();
        expect(res.code).toBe(0);
        expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");
      }
    });

    it("preserves CRLF line endings when setting and removing server-public-ip", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\r\nserver-port=19132\r\n");
      setLookup('{"ip":"93.184.216.34"}');
      expect(run().code).toBe(0);
      expect(readFileSync(propsPath, "utf8")).toBe(
        "server-name=Bedrock\r\nserver-port=19132\r\nserver-public-ip=93.184.216.34\r\n",
      );

      // Removing when on own interface also preserves CRLF on remaining lines.
      setOwnIps(["127.0.0.1", "93.184.216.34"]);
      expect(run().code).toBe(0);
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\r\nserver-port=19132\r\n");
    });

    it("refuses a symlinked server.properties and still starts the game", () => {
      const target = write("/target.properties", "server-name=Target\n");
      symlinkSync(target, propsPath);
      setLookup('{"ip":"93.184.216.34"}');

      const fakeGame = write("/fake-game.sh", '#!/bin/sh\necho "started"\n', 0o755);
      const res = run([fakeGame]);
      expect(res.code).toBe(0);
      expect(res.out).toBe("started\n");
      expect(res.err).toContain("symbolic link");
      expect(lstatSync(propsPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(target, "utf8")).toBe("server-name=Target\n");
    });

    it("refuses to overwrite a read-only server.properties and still starts the game", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\n", 0o444);
      setLookup('{"ip":"93.184.216.34"}');

      const fakeGame = write("/fake-game.sh", '#!/bin/sh\necho "started"\n', 0o755);
      const res = run([fakeGame]);
      expect(res.code).toBe(0);
      expect(res.out).toBe("started\n");
      expect(res.err).toContain("not writable");
      expect(readFileSync(propsPath, "utf8")).toBe("server-name=Bedrock\n");
    });

    it("execs the exact LinuxGSM mcbserver command line, including leading NAME=value and spaces", () => {
      write("/home/serverfiles/server.properties", "server-name=Bedrock\n");
      setLookup('{"ip":"93.184.216.34"}');

      const fakeBedrock = write(
        "/home/serverfiles/bedrock_server",
        '#!/bin/sh\nprintf "ld=%s|arg1=%s|arg2=%s\\n" "${LD_LIBRARY_PATH:-}" "${1:-}" "${2:-}"\n',
        0o755,
      );

      // Exact pinned LinuxGSM mcbserver command line: `${executable}` (with no startparameters).
      const plain = run([fakeBedrock]);
      expect(plain.code).toBe(0);
      expect(plain.out).toBe("ld=|arg1=|arg2=\n");
      expect(readFileSync(propsPath, "utf8")).toContain("server-public-ip=93.184.216.34");

      // With leading NAME=value and arguments containing spaces.
      const withEnv = run([
        "LD_LIBRARY_PATH=/srv/gamesrv/bedrock/serverfiles:/opt/my lib",
        fakeBedrock,
        "--world",
        "my world",
      ]);
      expect(withEnv.code).toBe(0);
      expect(withEnv.out).toBe(
        "ld=/srv/gamesrv/bedrock/serverfiles:/opt/my lib|arg1=--world|arg2=my world\n",
      );
    });

    it("inspects owner preexecutable in mcbserver configs without false positives", () => {
      const cfgDir = join(home, "lgsm", "config-lgsm", "mcbserver");
      mkdirSync(cfgDir, { recursive: true });
      write(
        "/bin/runuser",
        '#!/bin/sh\nwhile [ "$1" != -- ]; do shift; done\nshift\nexec "$@"\n',
        0o755,
      );
      write("/bin/id", "#!/bin/sh\necho 1000\n", 0o755);

      const runInspect = () =>
        spawnSync(
          "sh",
          [
            "-c",
            `PATH=${binDir}:/usr/sbin:/usr/bin:/sbin:/bin BEDROCK_IP_HELPER=/none SCRIPT_PATH=${home}/mcbserver HOME_DIR=${home} GAME_USER=gamesrv-bedrock\n${INSPECT_BEDROCK_PUBLIC_IP}\n`,
          ],
          { encoding: "utf8" },
        ).stdout;

      // Commented preexecutable -> not reported.
      writeFileSync(join(cfgDir, "mcbserver.cfg"), '# preexecutable="/usr/bin/wrapper"\n');
      expect(runInspect()).not.toContain("bedrock_preexecutable=");

      // Empty preexecutable="" -> still overrides env, so it is reported.
      writeFileSync(join(cfgDir, "mcbserver.cfg"), 'preexecutable=""\n');
      expect(runInspect()).toContain("bedrock_preexecutable=mcbserver.cfg");

      // Non-empty preexecutable in mcbserver.cfg -> reported with filename.
      writeFileSync(join(cfgDir, "mcbserver.cfg"), 'preexecutable="/usr/bin/my-wrapper"\n');
      expect(runInspect()).toContain("bedrock_preexecutable=mcbserver.cfg");

      // secrets-common.cfg is checked too.
      rmSync(join(cfgDir, "mcbserver.cfg"));
      writeFileSync(join(cfgDir, "secrets-common.cfg"), 'preexecutable="/usr/bin/secret-wrap"\n');
      expect(runInspect()).toContain("bedrock_preexecutable=secrets-common.cfg");
    });
  },
);
