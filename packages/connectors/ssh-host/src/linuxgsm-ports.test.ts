import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "@opscrew/core";
import { fakeSecret, materializeFixture, tempDir } from "@opscrew/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BASH_AVAILABLE, ShellHarness } from "./__fixtures__/shell-harness";
import type { HostFacts } from "./facts";
import type { GameMigrateStepParams } from "./game-migrate";
import { planGameMigrateFinish } from "./game-migrate-end";
import { planGameMigrateRollback } from "./game-migrate-hold";
import { hostPlanHash } from "./hash";
import {
  inspectLinuxGsm,
  type LinuxGsmFacts,
  linuxGsmConfigDir,
  linuxGsmInstalled,
  linuxGsmPortsHelperPath,
  linuxGsmStepScripts,
  linuxGsmTeardownStep,
  linuxGsmUnitName,
  type PlanLinuxGsmOptions,
  parseLinuxGsmFacts,
  planLinuxGsm,
  renderLinuxGsmJournalHelper,
  renderLinuxGsmJournalSudoers,
} from "./linuxgsm";
import {
  type DesiredLinuxGsmPorts,
  LINUXGSM_PORTS_BEGIN,
  LINUXGSM_PORTS_END,
} from "./linuxgsm-ports";
import { parseUfwAdded } from "./parse";
import type { HostStep } from "./types";

type InstallOptions = Extract<PlanLinuxGsmOptions, { enabled: true }>;

const LGSM = "#!/bin/sh\n# linuxgsm.sh, as these tests stand it in\n";
const HELPER = "#!/usr/bin/env node\n// The ports helper, as these tests stand it in.\n";
const pinned = {
  enabled: true,
  linuxgsmUrl:
    "https://raw.githubusercontent.com/GameServerManagers/LinuxGSM/9ca2e951c6e15d4db7184a60e1fd8a831b2cdb0f/linuxgsm.sh",
  linuxgsmSha256: sha256Hex(LGSM),
} as const;
const valheim = { ...pinned, app: "valheim", serverScript: "vhserver" } as const;
const armar = { ...pinned, app: "armar", serverScript: "armarserver" } as const;

/** A second Valheim world's moved port (feature 094's example). */
const VALHEIM_PORTS: DesiredLinuxGsmPorts = {
  variables: [{ name: "port", value: 2466 }],
  files: [],
};
const ARMAR_FILES = [
  { file: "armarserver_config.json", format: "json", pointer: "/bindPort", value: 2011 },
  { file: "armarserver_config.json", format: "json", pointer: "/publicPort", value: 2011 },
  { file: "armarserver_config.json", format: "json", pointer: "/a2s/port", value: 17787 },
] as const;
const ARMAR_PORTS: DesiredLinuxGsmPorts = { variables: [], files: ARMAR_FILES, helper: HELPER };

/** OpsCrew's block for `port` 2466. */
const BLOCK_2466 = `${LINUXGSM_PORTS_BEGIN}\nport="2466"\n${LINUXGSM_PORTS_END}\n`;

function installStep(options: InstallOptions) {
  const plan = planLinuxGsm(options);
  const [step] = plan.steps;
  if (!step) throw new Error("Expected an install step");
  return { plan, step, scripts: linuxGsmStepScripts(step) };
}

/** An intact install's facts for `options`, plus `extra`. */
function installed(options: InstallOptions, extra: Partial<LinuxGsmFacts> = {}): LinuxGsmFacts {
  return {
    userPresent: true,
    userIds: "998:997",
    homePresent: true,
    homeStat: "998:997:750",
    tmuxDirPresent: true,
    tmuxDirStat: "998:997:700",
    envPresent: false,
    linuxgsmSha256: options.linuxgsmSha256,
    serverScriptPresent: true,
    gameFilesPresent: true,
    unitSha256: String(installStep(options).step.params.unitSha256),
    journalHelperSha256: sha256Hex(renderLinuxGsmJournalHelper(options.app)),
    journalSudoersSha256: sha256Hex(renderLinuxGsmJournalSudoers(options.app)),
    journalHelperStat: "0:0:755",
    journalSudoersStat: "0:0:440",
    unitActive: true,
    unitEnabled: true,
    unitFailed: false,
    ...extra,
  };
}

const FIXTURES = fileURLToPath(new URL("./__fixtures__/linuxgsm-ports", import.meta.url));

/** A fixture file with its fake secrets filled in. */
async function fixture(name: string): Promise<string> {
  const dir = await tempDir("opscrew-lgsm-ports-");
  await materializeFixture(FIXTURES, dir);
  return readFile(join(dir, name), "utf8");
}

describe("the linuxgsm step's ports (feature 094, T9405)", () => {
  it("binds the managed settings, the file targets with the helper's SHA-256 and a created server's public ports", () => {
    const vh = installStep({
      ...valheim,
      ports: VALHEIM_PORTS,
      ufwPublicPorts: ["2466/udp", "2467/udp"],
    });
    expect(vh.step.params).toMatchObject({
      portVariables: "port=2466",
      ufwPublicPorts: "2466/udp 2467/udp",
      ufwComment: "opscrew-game-port valheim",
    });
    expect(vh.step.params).not.toHaveProperty("portFiles");
    expect(vh.step.params).not.toHaveProperty("installNodejs");
    expect(vh.scripts.payload).toBeUndefined();
    expect(vh.step.title).toContain(
      "write its ports as gamesrv-valheim (port 2466 in vhserver.cfg)",
    );
    expect(vh.step.title).toContain(
      'allow 2466/udp and 2467/udp in ufw with the comment "opscrew-game-port valheim" and delete that comment\'s rules for other ports',
    );
    expect(hostPlanHash(vh.plan)).not.toBe(hostPlanHash(planLinuxGsm(valheim)));
    // The block is written as the game user.
    expect(vh.scripts.apply).toContain(
      `| runuser -u "$GAME_USER" -- /bin/sh -c 'umask 027 && mkdir -p "$(dirname "$1")"`,
    );

    const ar = installStep({ ...armar, ports: ARMAR_PORTS });
    expect(JSON.parse(String(ar.step.params.portFiles))).toEqual(ARMAR_FILES);
    expect(ar.step.params.portsHelperSha256).toBe(sha256Hex(HELPER));
    expect(ar.step.title).toContain(
      "write its ports as gamesrv-armar (/bindPort 2011, /publicPort 2011, /a2s/port 17787 in armarserver_config.json through the ports helper)",
    );
    // The helper reaches the server on standard input, never in the script.
    const encoded = Buffer.from(HELPER, "utf8").toString("base64");
    expect(ar.scripts.payload).toBe(`${encoded}\n`);
    expect(ar.scripts.apply).not.toContain(encoded);
    // So a helper as large as the real one (about 100 KiB) keeps the script under its limit.
    const large = installStep({ ...armar, ports: { ...ARMAR_PORTS, helper: "x".repeat(150_000) } });
    expect(large.scripts.payload?.length).toBeGreaterThan(150_000);
  });

  it("keeps the parameters, the scripts and the hash of a plan without ports and public ports", () => {
    for (const options of [valheim, armar]) {
      const plain = installStep(options);
      for (const same of [
        { ...options, ports: { variables: [], files: [] } },
        { ...options, ufwPublicPorts: [] },
      ]) {
        const next = installStep(same);
        expect(next.plan).toEqual(plain.plan);
        expect(hostPlanHash(next.plan)).toBe(hostPlanHash(plain.plan));
        expect(next.scripts).toEqual(plain.scripts);
      }
      expect(
        Object.keys(plain.step.params).filter((key) => /^(port|ufw|installNodejs)/.test(key)),
      ).toEqual([]);
      expect(plain.scripts.payload).toBeUndefined();
      for (const script of [plain.scripts.check, plain.scripts.apply, plain.scripts.verify]) {
        expect(script).not.toMatch(/ports_|UFW_/);
      }
    }
  });

  it("refuses port parameters a tampered plan carries", () => {
    const { step } = installStep({
      ...armar,
      ports: { ...ARMAR_PORTS, variables: [{ name: "port", value: 2011 }] },
      ufwPublicPorts: ["2011/udp"],
    });
    const tampered: [Record<string, unknown>, RegExp][] = [
      [{ portsHelperSha256: sha256Hex("another helper") }, /portsHelperSha256/],
      [{ portsHelper: "another helper" }, /portsHelperSha256/],
      [{ ufwComment: "opscrew-game-port other" }, /ufwComment/],
      [{ ufwComment: "opscrew-public-port" }, /ufwComment/],
      [{ portVariables: "port=80" }, /portVariables/],
      [{ portVariables: "servername=2011" }, /portVariables/],
      [{ portVariables: "port=2011;reboot" }, /portVariables/],
      [{ portFiles: JSON.stringify([{ ...ARMAR_FILES[0], file: "../lgsm/x.cfg" }]) }, /portFiles/],
      [{ portFiles: "[]" }, /portFiles/],
      [{ ufwPublicPorts: "22/tcp 22/tcp" }, /ufwPublicPorts/],
      [{ ufwPublicPorts: "2011/udp;reboot" }, /ufwPublicPorts/],
    ];
    for (const [change, error] of tampered) {
      expect(
        () =>
          linuxGsmStepScripts({
            ...step,
            params: { ...step.params, ...change } as HostStep["params"],
          }),
        JSON.stringify(change),
      ).toThrow(error);
    }
    const { portsHelper: _helper, ...withoutHelper } = step.params;
    expect(() => linuxGsmStepScripts({ ...step, params: withoutHelper })).toThrow(/portsHelper/);
    const plain = installStep(valheim).step;
    expect(() =>
      linuxGsmStepScripts({ ...plain, params: { ...plain.params, installNodejs: true } }),
    ).toThrow(/installNodejs/);
    expect(() => planLinuxGsm({ ...armar, ports: { variables: [], files: ARMAR_FILES } })).toThrow(
      /ports helper/,
    );
    expect(() =>
      planLinuxGsm({
        ...valheim,
        ports: { variables: [{ name: "port", value: 1000 }], files: [] },
      }),
    ).toThrow(/1024/);
  });

  it("installs nodejs only with file targets and no agent already on the server", () => {
    const packages = (options: InstallOptions) =>
      /^APT_PACKAGES='([^']+)'$/m.exec(installStep(options).scripts.apply)?.[1]?.split(" ") ?? [];
    const agent = {
      script: "// the game's agent\n",
      boundsJson: JSON.stringify({
        schemaVersion: 1,
        app: "armar",
        service: "opscrew-gamesrv-armar.service",
        environment: "prod",
        allowedActions: ["status"],
        console: "linuxgsm",
      }),
    };
    const files = { ...armar, ports: ARMAR_PORTS };
    expect(packages(files)).toContain("nodejs");
    expect(installStep(files).step.title).toContain("(including sudo and nodejs)");
    expect(
      packages({ ...armar, ports: { ...ARMAR_PORTS, files: [], helper: undefined } }),
    ).not.toContain("nodejs");
    expect(packages({ ...valheim, ports: VALHEIM_PORTS })).not.toContain("nodejs");
    expect(packages(armar)).not.toContain("nodejs");
    // The agent's own step installs Node.js after this one: only an agent already there brings it.
    expect(packages({ ...files, nativeAgent: agent })).toContain("nodejs");
    const withAgent = { ...files, nativeAgent: agent };
    const current = installed(withAgent, { nativeAgentPresent: true });
    expect(packages({ ...withAgent, current })).not.toContain("nodejs");
    expect(installStep({ ...withAgent, current }).step.params).not.toHaveProperty("installNodejs");
  });

  it("is in place with every value in place, and restarts the game for a value that differs (Q10)", () => {
    const options = {
      ...armar,
      ports: { ...ARMAR_PORTS, variables: [{ name: "port", value: 2011 }] },
      ufwPublicPorts: ["2011/udp"],
    };
    const placed: Partial<LinuxGsmFacts> = {
      portsBlock: "in-place",
      portsFiles: "in-place",
      portsHelperSha256: sha256Hex(HELPER),
      portsHelperStat: "0:0:755",
      ufwOpen: ["22/tcp", "2011/udp"],
      ufwOwn: ["2011/udp"],
    };
    const step = (extra: Partial<LinuxGsmFacts>) =>
      installStep({ ...options, current: installed(options, { ...placed, ...extra }) }).step;
    expect(step({}).state).toBe("in-place");
    expect(step({}).title).toBe('Keep bare-metal LinuxGSM runtime (armarserver) for "armar"');
    const restarts = ", which restarts the game: OpsCrew stops it, writes them and starts it again";
    const portChanges: Partial<LinuxGsmFacts>[] = [
      { portsBlock: "change" },
      { portsFiles: "change" },
      { portsFiles: "unknown" },
    ];
    for (const drift of portChanges) {
      expect(step(drift).state, JSON.stringify(drift)).toBe("change");
      expect(step(drift).title).toContain(restarts);
    }
    const otherChanges: Partial<LinuxGsmFacts>[] = [
      { portsHelperSha256: sha256Hex("an older helper") },
      { portsHelperStat: "0:0:775" },
      { ufwOpen: ["22/tcp"] },
      { ufwOwn: ["2011/udp", "2012/udp"] },
    ];
    for (const drift of otherChanges) {
      expect(step(drift).state, JSON.stringify(drift)).toBe("change");
      expect(step(drift).title).not.toContain(restarts);
    }
    // A new game gets its ports before it first starts: nothing restarts.
    expect(installStep(options).step.title).not.toContain(restarts);
    expect(step({ portsBlock: "change", gameFilesPresent: false }).title).not.toContain(restarts);
  });

  it("blocks the step while secrets-<script>.cfg sets a managed setting, or a file or field is missing (FR-9415)", () => {
    const options = {
      ...armar,
      ports: {
        ...ARMAR_PORTS,
        variables: [
          { name: "port", value: 2011 },
          { name: "queryport", value: 2012 },
        ],
      },
    };
    const inSecrets = planLinuxGsm({
      ...options,
      current: installed(options, { portsSecrets: ["port"] }),
    });
    expect(inSecrets.steps[0]?.state).toBe("blocked");
    expect(inSecrets.findings).toEqual([
      {
        code: "linuxgsm-port-in-secrets",
        message:
          "secrets-armarserver.cfg in /srv/gamesrv/armar/lgsm/config-lgsm/armarserver sets port, which OpsCrew writes in armarserver.cfg for this game's ports. LinuxGSM reads secrets-armarserver.cfg last, so its value would win.",
        hint: "Remove the port line from secrets-armarserver.cfg (keep the others), then run the command again.",
      },
    ]);
    expect(inSecrets.steps[0]?.reason).toBe(inSecrets.findings[0]?.message);

    for (const [code, pointer] of [
      ["missing-field", "/a2s/port"],
      ["missing-file", "/bindPort"],
    ] as const) {
      const facts = parseLinuxGsmFacts(
        `ports_check=${JSON.stringify({ ok: false, code, error: "Missing.", file: "armarserver_config.json", pointer })}`,
      );
      expect(facts).toMatchObject({
        portsFiles: "missing",
        portsMissing: { file: "armarserver_config.json", pointer },
      });
      const missing = planLinuxGsm({ ...options, current: installed(options, facts) });
      expect(missing.steps[0]?.state).toBe("blocked");
      expect(missing.findings).toEqual([
        {
          code: "linuxgsm-port-field-missing",
          message: `OpsCrew can't write the game's port at ${pointer} in armarserver_config.json (in /srv/gamesrv/armar/serverfiles): the file or that field is missing.`,
          hint: "Check the file and pointer linuxgsm.ports gives for this port, fix the plan, then run the command again.",
        },
      ]);
    }
  });

  it("reads the port facts by name only, and the ufw rules ufw allows and those under the game's own comment", () => {
    const facts = parseLinuxGsmFacts(
      [
        "ports_block=change",
        "ports_secrets=port,queryport",
        `ports_helper_sha256=${sha256Hex(HELPER)}`,
        "ports_helper_stat=0:0:755",
        'ports_check={"ok":true,"mode":"check","differing":[{"file":"a.json","pointer":"/p"}]}',
        "ufw_open=22/tcp 2456/udp 2466/udp ",
        "ufw_own=2466/udp ",
      ].join("\n"),
    );
    expect(facts).toMatchObject({
      portsBlock: "change",
      portsSecrets: ["port", "queryport"],
      portsHelperSha256: sha256Hex(HELPER),
      portsHelperStat: "0:0:755",
      portsFiles: "change",
      ufwOpen: ["22/tcp", "2456/udp", "2466/udp"],
      ufwOwn: ["2466/udp"],
    });
    expect(parseLinuxGsmFacts("ports_check=").portsFiles).toBe("unknown");
    expect(
      parseLinuxGsmFacts('ports_check={"ok":false,"code":"owner-mismatch","error":"x"}').portsFiles,
    ).toBe("unknown");
    expect(parseLinuxGsmFacts("ufw_open=\nufw_own=")).toMatchObject({ ufwOpen: [], ufwOwn: [] });
    expect(parseLinuxGsmFacts("")).not.toHaveProperty("ufwOpen");
  });

  it("removes a game whose ports helper or own-comment ufw rule is left, never for another comment's rule", () => {
    const firewall = (...ufwRules: { rule: string; comment: string | null }[]) =>
      ({
        firewall: { ufw: "active", ufwRules, ufwDefaults: null, foreign: [] },
      }) as unknown as HostFacts;
    expect(
      linuxGsmTeardownStep(
        firewall({ rule: "allow 2466/udp", comment: "opscrew-game-port valheim" }),
        "valheim",
        false,
      ),
    ).toMatchObject({ id: "linuxgsm", state: "change", params: { app: "valheim", remove: true } });
    expect(
      linuxGsmTeardownStep(
        firewall(
          { rule: "allow 2011/udp", comment: "opscrew-game-port armar" },
          { rule: "allow 2466/udp", comment: "opscrew-public-port" },
          { rule: "allow 2467/udp", comment: "opscrew-game-port valheim-2" },
        ),
        "valheim",
        false,
      ),
    ).toBeUndefined();
    const gone: LinuxGsmFacts = {
      userPresent: true,
      homePresent: true,
      tmuxDirPresent: true,
      serverScriptPresent: true,
      unitActive: false,
      unitEnabled: false,
      envPresent: false,
    };
    expect(linuxGsmInstalled(gone)).toBe(false);
    expect(linuxGsmInstalled({ ...gone, ufwOpen: ["2466/udp"], ufwOwn: [] })).toBe(false);
    expect(linuxGsmInstalled({ ...gone, ufwOwn: ["2466/udp"] })).toBe(true);
    expect(linuxGsmInstalled({ ...gone, portsHelperSha256: sha256Hex(HELPER) })).toBe(true);
    const removal = planLinuxGsm({
      app: "valheim",
      enabled: false,
      current: { ...gone, ufwOwn: ["2466/udp"] },
    });
    expect(removal.steps[0]?.state).toBe("change");
  });

  it("writes valid shell for every kind of port", () => {
    const { scripts } = installStep({
      ...armar,
      ports: { ...ARMAR_PORTS, variables: [{ name: "port", value: 2011 }] },
      ufwPublicPorts: ["2011/udp"],
    });
    const [removal] = planLinuxGsm({ app: "armar", enabled: false }).steps;
    const [retaining] = planLinuxGsm({
      app: "armar",
      enabled: false,
      retainPorts: ["2011/udp"],
    }).steps;
    if (!removal || !retaining) throw new Error("Expected a removal step");
    const removed = linuxGsmStepScripts(removal);
    const retained = linuxGsmStepScripts(retaining);
    for (const script of [
      scripts.check,
      scripts.apply,
      scripts.verify,
      removed.check,
      removed.apply,
      removed.verify,
      retained.apply,
    ]) {
      execFileSync("sh", ["-n"], { input: script, stdio: ["pipe", "pipe", "pipe"] });
    }
  });

  it("binds ports, ufwPublicPorts and retainPorts to the plan's hash (constitution I)", () => {
    const hash = (options: PlanLinuxGsmOptions) => hostPlanHash(planLinuxGsm(options));
    const moved = (value: number): DesiredLinuxGsmPorts => ({
      variables: [{ name: "port", value }],
      files: [],
    });
    // The install step: each port's value, and each public port ufw allows.
    expect(hash({ ...valheim, ports: moved(2466) })).not.toBe(hash(valheim));
    expect(hash({ ...valheim, ports: moved(2476) })).not.toBe(
      hash({ ...valheim, ports: moved(2466) }),
    );
    expect(hash({ ...valheim, ufwPublicPorts: ["2466/udp"] })).not.toBe(hash(valheim));
    expect(hash({ ...valheim, ufwPublicPorts: ["2466/udp", "2467/udp"] })).not.toBe(
      hash({ ...valheim, ufwPublicPorts: ["2466/udp"] }),
    );
    expect(hash({ ...valheim, ufwPublicPorts: ["2466/tcp"] })).not.toBe(
      hash({ ...valheim, ufwPublicPorts: ["2466/udp"] }),
    );
    // The removal: the ports ufw keeps.
    const removal = { app: "valheim", enabled: false } as const;
    expect(hash({ ...removal, retainPorts: ["2456/udp"] })).not.toBe(hash(removal));
    expect(hash({ ...removal, retainPorts: ["2456/udp", "2457/udp"] })).not.toBe(
      hash({ ...removal, retainPorts: ["2456/udp"] }),
    );
    expect(hash({ ...removal, purgeData: true, retainPorts: ["2456/udp"] })).not.toBe(
      hash({ ...removal, retainPorts: ["2456/udp"] }),
    );
  });

  it("keeps the parameters, the scripts and the hash of a removal without ports to keep", () => {
    for (const purgeData of [false, true]) {
      const plain = planLinuxGsm({ app: "valheim", enabled: false, purgeData });
      const same = planLinuxGsm({ app: "valheim", enabled: false, purgeData, retainPorts: [] });
      expect(same).toEqual(plain);
      expect(hostPlanHash(same)).toBe(hostPlanHash(plain));
      const [step] = plain.steps;
      if (!step) throw new Error("Expected a removal step");
      expect(step.params).toEqual({
        app: "valheim",
        remove: true,
        ...(purgeData ? { purgeData } : {}),
      });
      expect(step.title).not.toContain("ufw");
      const scripts = linuxGsmStepScripts(step);
      expect(scripts).toEqual(linuxGsmStepScripts(same.steps[0] as HostStep));
      for (const script of [scripts.check, scripts.apply, scripts.verify]) {
        expect(script).not.toContain("RETAIN_");
      }
      expect(scripts.apply).toContain(
        'for r in $(ufw_rules own); do ufw --force delete allow "$r" >/dev/null; done',
      );
    }
  });

  it("keeps a removal's ports in ufw under the public port comment, and refuses invalid ones", () => {
    const [step] = planLinuxGsm({
      app: "valheim",
      enabled: false,
      purgeData: true,
      retainPorts: ["2456/udp", "2457/udp"],
    }).steps;
    if (!step) throw new Error("Expected a removal step");
    expect(step.params).toEqual({
      app: "valheim",
      remove: true,
      purgeData: true,
      retainPorts: "2456/udp 2457/udp",
    });
    expect(step.title).toContain(
      'ufw keeps allowing 2456/udp and 2457/udp, which the app still serves, under the comment "opscrew-public-port"',
    );
    const scripts = linuxGsmStepScripts(step);
    expect(scripts.apply).toContain("RETAIN_PORTS='2456/udp 2457/udp'");
    expect(scripts.apply).toContain("RETAIN_COMMENT='opscrew-public-port'");
    // The check stays. Verify lets a kept port still under the game's own comment pass with a
    // warning, for a ufw that skips the relabel (lead's ruling of 2026-12-21 on #424).
    const [plain] = planLinuxGsm({ app: "valheim", enabled: false, purgeData: true }).steps;
    if (!plain) throw new Error("Expected a removal step");
    const plainScripts = linuxGsmStepScripts(plain);
    expect(scripts.check).toBe(plainScripts.check);
    expect(scripts.verify).not.toBe(plainScripts.verify);
    expect(scripts.verify).toContain("opscrew: warning: ufw still allows");
    expect(plainScripts.verify).not.toContain("RETAIN_PORTS");
    expect(scripts.apply).not.toBe(plainScripts.apply);
    for (const retainPorts of [
      "2456/udp;reboot",
      "2456/udp 2456/udp",
      "22",
      "",
      "2456/udp  2457/udp",
    ]) {
      expect(() =>
        linuxGsmStepScripts({ ...step, params: { ...step.params, retainPorts } }),
      ).toThrow(/removal step is invalid/);
    }
    expect(() =>
      planLinuxGsm({ app: "valheim", enabled: false, retainPorts: ["2456/udp", "2456"] }),
    ).toThrow(/Invalid ports to keep allowed in ufw/);
  });
});

// Match the harness PATH instead of accidentally probing Windows' find.exe.
const hasGnuFind =
  spawnSync("sh", ["-c", "PATH=/usr/bin:/bin; find . -maxdepth 0 -printf x -quit"], {
    encoding: "utf8",
  }).stdout === "x";

describe.skipIf(!(BASH_AVAILABLE && hasGnuFind))(
  "the linuxgsm step's ports on a server (requires Bash and GNU find)",
  () => {
    let h: ShellHarness;
    /** Every inspection's output, to show no secret reaches it. */
    let outputs: string[];
    const VH_DIR = linuxGsmConfigDir("valheim", "vhserver");
    const VH_CFG = `${VH_DIR}/vhserver.cfg`;
    const VH_SECRETS = `${VH_DIR}/secrets-vhserver.cfg`;
    const RULES = "/state/ufw.rules";
    // Also moves the LinuxGSM paths outside the shared harness's, and Node.js.
    const run = (script: string, input?: string) =>
      h.run(
        script.replace(
          /\/etc\/sudoers\.d|\/usr\/local\/libexec|\/tmp\/opscrew-lgsm\.|\/usr\/bin\/node/g,
          (p) => h.posix(p),
        ),
        input,
      );
    const apply = (step: HostStep) => {
      const scripts = linuxGsmStepScripts(step);
      return run(scripts.apply, scripts.payload);
    };
    const inspect = (options: InstallOptions) =>
      inspectLinuxGsm(
        {
          host: "localhost",
          run: async (command) => {
            const result = run(command);
            outputs.push(result.stdout, result.stderr);
            return { ...result, exitCode: result.status ?? 1, timedOut: false };
          },
        },
        options.app,
        options.serverScript,
        "root",
        undefined,
        options.ports,
      );
    const rules = () => (h.read(RULES) ?? "").split("\n").filter((line) => line !== "");
    /** A game LinuxGSM already installed: its launchers and a game file. */
    const installGame = (app: string, script: string) => {
      const home = `/srv/gamesrv/${app}`;
      h.write(`${home}/linuxgsm.sh`, LGSM);
      h.write(`${home}/${script}`, "#!/bin/sh\n");
      for (const file of ["linuxgsm.sh", script]) chmodSync(h.native(`${home}/${file}`), 0o750);
      h.write(`${home}/serverfiles/game`, "installed\n");
    };

    beforeEach(() => {
      h = new ShellHarness();
      outputs = [];
      h.write("/etc/systemd/system/.keep", "");
      h.write("/etc/sudoers.d/.keep", "");
      h.write("/tmp/.keep", "");
      for (const name of ["apt-get", "docker", "visudo", "crontab"]) h.stub(name, "exit 0");
      h.stub("curl", "exit 1");
      h.stub("dpkg", 'if [ "$1" = --print-architecture ]; then echo amd64; fi');
      h.stub("id", "echo 42");
      h.stub("pgrep", "exit 1", { log: false });
      // ShellHarness already stubs flock. Simulate timeout without GNU coreutils.
      h.stub("timeout", '[ "$1" = -k ] || exit 13\nshift 3\nexec "$@"', { log: false });
      h.stub(
        "stat",
        `case "$2" in
  %s) wc -c < "$3" | tr -d ' '; exit ;;
  %a) echo 640; exit ;;
esac
case "$3" in
  */.tmux) echo 42:42:700 ;;
  */libexec/opscrew-linuxgsm-*) echo 0:0:755 ;;
  */sudoers.d/opscrew-linuxgsm-journal-*) echo 0:0:440 ;;
  *) echo 42:42:750 ;;
esac`,
        { log: false },
      );
      // Commands run as a game's user (runuser sets USER and HOME as su does).
      h.stub(
        "runuser",
        `[ "$1" = -u ] && [ "$3" = -- ] || exit 12
case "$2" in gamesrv-valheim|gamesrv-armar) ;; *) exit 12 ;; esac
export USER="$2" HOME="${h.posix("/srv/gamesrv")}/\${2#gamesrv-}" S
shift 3
exec "$@"`,
        { log: false },
      );
      // Per unit; it keeps Valheim's config as the game stops and as it starts.
      h.stub(
        "systemctl",
        `for unit do :; done
case "$1" in
  enable) touch "$S/enabled-$unit" "$S/active-$unit"; cp "${h.posix(VH_CFG)}" "$S/at-start" 2>/dev/null || true ;;
  disable) rm -f "$S/enabled-$unit" ;;
  stop) rm -f "$S/active-$unit"; cp "${h.posix(VH_CFG)}" "$S/at-stop" 2>/dev/null || true ;;
  start) [ ! -f "$S/start-fails" ] || exit 1; touch "$S/active-$unit" ;;
  is-active) [ -f "$S/active-$unit" ] ;;
  is-enabled) [ -f "$S/enabled-$unit" ] ;;
  is-failed) exit 1 ;;
esac`,
      );
      // ufw's rules, as \`ufw show added\` prints them; a rule's port is its key, as in ufw.
      h.stub(
        "ufw",
        `R="$S/ufw.rules"
touch "$R"
drop() { awk -v r="$1" '$3 != r' "$R" > "$R.new" && mv "$R.new" "$R"; }
case "$1" in
  show) echo "Added user rules (see 'ufw status' for running firewall):"; cat "$R" ;;
  allow)
    # An older ufw keeps an existing rule as it is, its comment too ($S/ufw-skips).
    if [ -f "$S/ufw-skips" ] && awk -v r="$2" '$3 == r { f = 1 } END { exit !f }' "$R"; then echo "Skipping adding existing rule"; exit 0; fi
    [ ! -f "$S/ufw-allow-fails" ] || exit 1
    drop "$2"
    if [ "$3" = comment ]; then printf "ufw allow %s comment '%s'\\n" "$2" "$4" >> "$R"; else printf 'ufw allow %s\\n' "$2" >> "$R"; fi ;;
  --force) [ "$2 $3" = "delete allow" ] || exit 2; drop "$4" ;;
  *) exit 2 ;;
esac`,
      );
      // Node.js running the ports helper: check compares the targets with the last write, and
      // $S/helper-answer is an error it reports instead.
      h.write(
        "/usr/bin/node",
        `#!/bin/sh
S='${h.root}/state'
[ "$1" != -e ] || exit 0
input=$(cat)
mode=$(printf '%s' "$input" | sed 's/^{"mode":"\\([a-z]*\\)".*/\\1/')
targets=$(printf '%s' "$input" | sed 's/^{"mode":"[a-z]*","targets":\\(.*\\)}$/\\1/')
printf '%s\\n' "node $USER $mode $1 $2" >> '${h.root}/calls.log'
if [ -f "$S/helper-answer" ]; then cat "$S/helper-answer" >&2; exit 1; fi
case "$mode" in
  check)
    if [ "$(cat "$S/files-$USER" 2>/dev/null)" = "$targets" ]; then echo '{"ok":true,"mode":"check","differing":[]}'
    else echo '{"ok":true,"mode":"check","differing":[{"file":"armarserver_config.json","pointer":"/bindPort"}]}'; fi ;;
  write) printf '%s' "$targets" > "$S/files-$USER"; echo '{"ok":true,"mode":"write","changed":[]}' ;;
esac
`,
      );
      chmodSync(h.native("/usr/bin/node"), 0o755);
    });
    afterEach(() => h.dispose());

    it("writes the block at the end of vhserver.cfg, keeping the owner's lines, then keeps it in place", async () => {
      installGame("valheim", "vhserver");
      const owner = await fixture("vhserver.cfg");
      const managed = await fixture("vhserver-managed.cfg");
      expect(managed).toBe(`${owner}${BLOCK_2466}`);
      h.write(VH_CFG, owner);
      const options = { ...valheim, ports: VALHEIM_PORTS };
      const before = await inspect(options);
      expect(before.portsBlock).toBe("change");
      const { step, scripts } = installStep({ ...options, current: before });
      expect(step.state).toBe("change");
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      expect(h.read(VH_CFG)).toBe(managed);
      expect(run(scripts.verify).status).toBe(0);
      expect(run(scripts.check).stdout).toContain("state=in-place");
      const after = await inspect(options);
      expect(after.portsBlock).toBe("in-place");
      expect(installStep({ ...options, current: after }).step.state).toBe("in-place");

      // An earlier block, with a line the owner added after it, is replaced at the end.
      h.write(VH_CFG, `${managed.replace('port="2466"', 'port="2456"')}maxplayers="10"\n`);
      expect((await inspect(options)).portsBlock).toBe("change");
      expect(run(scripts.check).stdout).toContain("state=change");
      expect(apply(step).status).toBe(0);
      expect(h.read(VH_CFG)).toBe(`${owner}maxplayers="10"\n${BLOCK_2466}`);
    });

    it("writes the block as the whole file when vhserver.cfg is missing", async () => {
      installGame("valheim", "vhserver");
      const options = { ...valheim, ports: VALHEIM_PORTS };
      const result = apply(installStep({ ...options, current: await inspect(options) }).step);
      expect(result.status, result.stderr).toBe(0);
      expect(h.read(VH_CFG)).toBe(BLOCK_2466);
    });

    it("blocks while secrets-vhserver.cfg sets port, naming the file and the setting, never a value", async () => {
      installGame("valheim", "vhserver");
      const owner = await fixture("vhserver.cfg");
      h.write(VH_CFG, owner);
      h.write(VH_SECRETS, await fixture("secrets-vhserver.cfg"));
      const password = fakeSecret("generic-password");
      expect(h.read(VH_SECRETS)).toContain(password);
      const options = { ...valheim, ports: VALHEIM_PORTS };
      const current = await inspect(options);
      expect(current.portsSecrets).toEqual(["port"]);
      const plan = planLinuxGsm({ ...options, current });
      const [step] = plan.steps;
      if (!step) throw new Error("Expected an install step");
      expect(step.state).toBe("blocked");
      expect(plan.findings.map((finding) => finding.code)).toEqual(["linuxgsm-port-in-secrets"]);
      expect(plan.findings[0]?.message).toContain(`secrets-vhserver.cfg in ${VH_DIR} sets port,`);
      // Applied anyway, the step refuses before it stops the game or writes its ports.
      const result = apply(step);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("/secrets-vhserver.cfg sets port, which OpsCrew writes in");
      expect(h.read(VH_CFG)).toBe(owner);
      const seen = [JSON.stringify(plan), JSON.stringify(current), ...outputs, result.stderr];
      expect(seen.join("\n")).not.toContain(password);
    });

    it("writes the game's own port fields through the ports helper as the game user, with nodejs from apt", async () => {
      installGame("armar", "armarserver");
      const options = { ...armar, ports: ARMAR_PORTS };
      const before = await inspect(options);
      expect(before).not.toHaveProperty("portsFiles");
      const { step, scripts } = installStep({ ...options, current: before });
      expect(step.state).toBe("change");
      h.clearCalls();
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      const helper = linuxGsmPortsHelperPath("armar");
      const at = `${h.posix(helper)} ${h.posix("/srv/gamesrv/armar/serverfiles")}`;
      expect(h.calls().filter((call) => call.startsWith("node "))).toEqual([
        `node gamesrv-armar check ${at}`,
        `node gamesrv-armar write ${at}`,
      ]);
      expect(h.calls().some((call) => /^apt-get .* install .*\bnodejs$/.test(call))).toBe(true);
      expect(h.read(helper)).toBe(HELPER);
      expect(JSON.parse(h.read("/state/files-gamesrv-armar") ?? "")).toEqual(ARMAR_FILES);
      expect(run(scripts.verify).status).toBe(0);
      expect(run(scripts.check).stdout).toContain("state=in-place");
      const after = await inspect(options);
      expect(after).toMatchObject({
        portsFiles: "in-place",
        portsHelperSha256: sha256Hex(HELPER),
        portsHelperStat: "0:0:755",
      });
      expect(installStep({ ...options, current: after }).step.state).toBe("in-place");
      // The helper comes from the approved plan's payload only.
      expect(run(scripts.apply).stderr).toContain("The ports helper did not reach the server.");
      const other = run(scripts.apply, `${Buffer.from("another helper").toString("base64")}\n`);
      expect(other.stderr).toContain("The ports helper does not match the approved plan's hash.");
      expect(h.read(helper)).toBe(HELPER);
    });

    it("stops a running game before writing a changed port and starts it after, and leaves it running otherwise (Q10)", async () => {
      installGame("valheim", "vhserver");
      h.write(VH_CFG, await fixture("vhserver.cfg"));
      expect(apply(installStep({ ...valheim, ports: VALHEIM_PORTS }).step).status).toBe(0);
      const unit = linuxGsmUnitName("valheim");
      const moved = {
        ...valheim,
        ports: { variables: [{ name: "port", value: 2476 }], files: [] },
      };
      const { step } = installStep({ ...moved, current: await inspect(moved) });
      expect(step.state).toBe("change");
      expect(step.title).toContain(
        "(port 2476 in vhserver.cfg), which restarts the game: OpsCrew stops it, writes them and starts it again",
      );
      const lifecycle = () => h.calls().filter((call) => /^systemctl (stop|enable)/.test(call));
      h.clearCalls();
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      expect(lifecycle()).toEqual([`systemctl stop ${unit}`, `systemctl enable --now ${unit}`]);
      expect(h.read("/state/at-stop")).toContain('port="2466"');
      expect(h.read("/state/at-start")).toContain('port="2476"');
      h.clearCalls();
      expect(apply(step).status).toBe(0);
      expect(lifecycle()).toEqual([`systemctl enable --now ${unit}`]);
    });

    it("starts a running game again when the change of its ports fails halfway, and says why", async () => {
      installGame("valheim", "vhserver");
      h.write(VH_CFG, await fixture("vhserver.cfg"));
      expect(apply(installStep({ ...valheim, ports: VALHEIM_PORTS }).step).status).toBe(0);
      const unit = linuxGsmUnitName("valheim");
      const moved = {
        ...valheim,
        ports: { variables: [{ name: "port", value: 2476 }], files: [] },
      };
      const { step } = installStep({ ...moved, current: await inspect(moved) });
      // The disk is full: the new config can't be written.
      h.stub(
        "mkdir",
        'case "$*" in *config-lgsm*) exit 1 ;; esac\nPATH=/usr/bin:/bin\nexec mkdir "$@"',
        { log: false },
      );
      h.clearCalls();
      const failed = apply(step);
      expect(failed.status).toBe(3);
      expect(failed.stderr).toContain("Could not write ");
      expect(h.calls().filter((call) => /^systemctl (stop|start|enable)/.test(call))).toEqual([
        `systemctl stop ${unit}`,
        `systemctl start ${unit}`,
      ]);
      expect(h.read(`/state/active-${unit}`)).toBeDefined();
      expect(h.read(VH_CFG)).toContain('port="2466"');

      expect(failed.stderr).not.toContain("The game is stopped now");

      // It can't start again either: the message says so, and what starts it.
      h.write("/state/start-fails", "");
      const down = apply(step);
      expect(down.status).toBe(3);
      expect(down.stderr).toContain("Could not write ");
      expect(down.stderr).toContain(
        `The game is stopped now: ${unit} did not start again after this failure. Run the command again, which starts it.`,
      );
      expect(h.exists(`/state/active-${unit}`)).toBe(false);
      rmSync(h.native("/state/start-fails"));

      // A game its owner stopped stays stopped.
      h.clearCalls();
      expect(apply(step).status).toBe(3);
      expect(h.calls().filter((call) => /^systemctl (stop|start|enable)/.test(call))).toEqual([]);
    });

    it("checks that ufw is there before it stops the game", async () => {
      installGame("valheim", "vhserver");
      const { step } = installStep({
        ...valheim,
        ports: VALHEIM_PORTS,
        ufwPublicPorts: ["2466/udp"],
      });
      const { apply: script } = linuxGsmStepScripts(step);
      const check = script.indexOf("ufw is not installed on this server");
      expect(check).toBeGreaterThan(0);
      expect(check).toBeLessThan(script.indexOf("apt_get update"));
      expect(check).toBeLessThan(script.indexOf('systemctl stop "$UNIT_NAME"'));
    });

    it("reads no more than 1 MiB of the files the game's user can write", async () => {
      installGame("valheim", "vhserver");
      const large = `${"# filler\n".repeat(120_000)}`;
      expect(large.length).toBeGreaterThan(1_048_576);
      const options = { ...valheim, ports: VALHEIM_PORTS };
      h.write(VH_CFG, large);
      expect((await inspect(options)).portsBlock).toBe("change");
      const { step } = installStep({ ...options, current: await inspect(options) });
      const config = apply(step);
      expect(config.status).not.toBe(0);
      expect(config.stderr).toContain("it is larger than 1 MiB");
      expect(h.read(VH_CFG)).toBe(large);

      h.write(VH_CFG, "");
      h.write(VH_SECRETS, large);
      const secrets = apply(step);
      expect(secrets.status).not.toBe(0);
      expect(secrets.stderr).toContain("Check that it is a readable file of at most 1 MiB");
    });

    it("refuses a missing file or field before it stops the game, and the plan is blocked", async () => {
      installGame("armar", "armarserver");
      const options = { ...armar, ports: ARMAR_PORTS };
      const { step } = installStep(options);
      expect(apply(step).status).toBe(0);
      h.write(
        "/state/helper-answer",
        JSON.stringify({
          ok: false,
          code: "missing-field",
          error: "Missing field /a2s/port in armarserver_config.json.",
          file: "armarserver_config.json",
          pointer: "/a2s/port",
        }),
      );
      const current = await inspect(options);
      expect(current).toMatchObject({
        portsFiles: "missing",
        portsMissing: { file: "armarserver_config.json", pointer: "/a2s/port" },
      });
      const plan = planLinuxGsm({ ...options, current });
      expect(plan.steps[0]?.state).toBe("blocked");
      expect(plan.findings.map((finding) => finding.code)).toEqual(["linuxgsm-port-field-missing"]);
      h.clearCalls();
      const result = apply(step);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(
        "could not check the game's ports in its config files: Missing field /a2s/port in armarserver_config.json.",
      );
      expect(h.calls().filter((call) => call.startsWith("systemctl stop"))).toEqual([]);
    });

    it("allows the game's public ports under its own comment and deletes only its own stale rules (FR-9416)", async () => {
      installGame("valheim", "vhserver");
      const others = [
        "ufw allow 22/tcp",
        "ufw allow 2011/udp comment 'opscrew-game-port armar'",
        "ufw allow 2470/udp comment 'opscrew-game-port valheim-2'",
        "ufw allow 443/tcp comment 'opscrew-public-port'",
        "ufw allow 2467/udp comment 'the owner'",
      ];
      h.write(
        RULES,
        `${[...others, "ufw allow 2468/udp comment 'opscrew-game-port valheim'"].join("\n")}\n`,
      );
      const options = {
        ...valheim,
        ports: VALHEIM_PORTS,
        ufwPublicPorts: ["2466/udp", "2467/udp"],
      };
      const before = await inspect(options);
      expect(before.ufwOwn).toEqual(["2468/udp"]);
      const { step, scripts } = installStep({ ...options, current: before });
      expect(step.state).toBe("change");
      h.clearCalls();
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      expect(h.calls().filter((call) => /^ufw (allow|--force)/.test(call))).toEqual([
        "ufw allow 2466/udp comment opscrew-game-port valheim",
        "ufw --force delete allow 2468/udp",
      ]);
      expect(rules()).toEqual([
        ...others,
        "ufw allow 2466/udp comment 'opscrew-game-port valheim'",
      ]);
      expect(run(scripts.verify).status).toBe(0);
      expect(run(scripts.check).stdout).toContain("state=in-place");
      expect(installStep({ ...options, current: await inspect(options) }).step.state).toBe(
        "in-place",
      );
    });

    it.each([
      ["a ufw that changes the rule's comment", false],
      ["an older ufw that skips a rule it has", true],
    ])("takes over a port open only under another game's comment, with %s", async (_ufw, skips) => {
      installGame("valheim", "vhserver");
      h.write(
        RULES,
        `${["ufw allow 22/tcp", "ufw allow 2466/udp comment 'opscrew-game-port armar'"].join("\n")}\n`,
      );
      if (skips) h.write("/state/ufw-skips", "");
      const options = { ...valheim, ufwPublicPorts: ["2466/udp"] };
      const before = await inspect(options);
      // The other game's step would close it, so it doesn't count as open.
      expect(before).toMatchObject({ ufwOpen: ["22/tcp"], ufwOwn: [] });
      const { step } = installStep({ ...options, current: before });
      expect(step.state).toBe("change");
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      const scripts = linuxGsmStepScripts(step);
      expect(run(scripts.verify).status).toBe(0);
      const taken = ["ufw allow 22/tcp", "ufw allow 2466/udp comment 'opscrew-game-port valheim'"];
      expect(rules()).toEqual(taken);
      const after = await inspect(options);
      expect(installStep({ ...options, current: after }).step.state).toBe("in-place");

      // The other game's removal, which deletes every rule of its own, leaves it open.
      const [removal] = planLinuxGsm({ app: "armar", enabled: false, purgeData: false }).steps;
      if (!removal) throw new Error("Expected a removal step");
      expect(run(linuxGsmStepScripts(removal).apply).status).toBe(0);
      expect(rules()).toEqual(taken);
    });

    it("names the port that is closed when its rule can't be added again, and opens it on the next run (N6)", async () => {
      installGame("valheim", "vhserver");
      h.write(RULES, "ufw allow 2466/udp comment 'opscrew-game-port armar'\n");
      h.write("/state/ufw-skips", "");
      h.write("/state/ufw-allow-fails", "");
      const options = { ...valheim, ufwPublicPorts: ["2466/udp"] };
      const failed = apply(installStep({ ...options, current: await inspect(options) }).step);
      expect(failed.status).toBe(3);
      expect(failed.stderr).toContain(
        "ufw could not add the rule for 2466/udp again, so 2466/udp is closed now. Run the command again, which opens it.",
      );
      expect(rules()).toEqual([]);

      rmSync(h.native("/state/ufw-allow-fails"));
      const { step } = installStep({ ...options, current: await inspect(options) });
      expect(step.state).toBe("change");
      const again = apply(step);
      expect(again.status, again.stderr).toBe(0);
      expect(rules()).toEqual(["ufw allow 2466/udp comment 'opscrew-game-port valheim'"]);
    });

    it("Q4: a first game alone on a server OpsCrew created now opens its public ports in ufw", async () => {
      installGame("valheim", "vhserver");
      const options = { ...valheim, ufwPublicPorts: ["2456/udp", "2457/udp"] };
      const { step, scripts } = installStep({ ...options, current: await inspect(options) });
      expect(step.params).toMatchObject({
        ufwPublicPorts: "2456/udp 2457/udp",
        ufwComment: "opscrew-game-port valheim",
      });
      expect(step.params).not.toHaveProperty("portVariables");
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      expect(rules()).toEqual([
        "ufw allow 2456/udp comment 'opscrew-game-port valheim'",
        "ufw allow 2457/udp comment 'opscrew-game-port valheim'",
      ]);
      expect(run(scripts.verify).status).toBe(0);
      expect(installStep({ ...options, current: await inspect(options) }).step.state).toBe(
        "in-place",
      );
    });

    it("deletes its rules once the game's last public port is removed, and nobody else's (FR-9416)", async () => {
      installGame("valheim", "vhserver");
      const others = [
        "ufw allow 22/tcp",
        "ufw allow 2011/udp comment 'opscrew-game-port armar'",
        "ufw allow 2470/udp comment 'opscrew-game-port valheim-2'",
      ];
      h.write(RULES, `${others.join("\n")}\n`);
      const open = { ...valheim, ufwPublicPorts: ["2456/udp", "2457/udp"] };
      expect(apply(installStep({ ...open, current: await inspect(open) }).step).status).toBe(0);
      expect(rules()).toHaveLength(5);

      const closed = { ...valheim, ufwPublicPorts: [] };
      const { step, scripts } = installStep({ ...closed, current: await inspect(closed) });
      expect(step.state).toBe("change");
      expect(step.params).toMatchObject({
        ufwPublicPorts: "",
        ufwComment: "opscrew-game-port valheim",
      });
      expect(step.title).toContain(
        ', delete the ufw rules with the comment "opscrew-game-port valheim": the game has no public port any more',
      );
      expect(run(scripts.check).stdout).toContain("state=change");
      const result = apply(step);
      expect(result.status, result.stderr).toBe(0);
      expect(rules()).toEqual(others);
      expect(run(scripts.verify).status).toBe(0);
      // Then the step is as for a game that never had one: the same parameters and hash.
      const after = await inspect(closed);
      expect(after.ufwOwn).toEqual([]);
      const next = installStep({ ...closed, current: after });
      expect(next.step.state).toBe("in-place");
      expect(next.step.params).toEqual(installStep(valheim).step.params);
    });

    it("removes only its own comment's rules and its own helper from a server with a second game (FR-9417)", async () => {
      installGame("valheim", "vhserver");
      installGame("armar", "armarserver");
      const shared = "ufw allow 443/tcp comment 'opscrew-public-port'";
      h.write(RULES, `${shared}\n`);
      const vh = { ...valheim, ports: VALHEIM_PORTS, ufwPublicPorts: ["2466/udp", "2467/udp"] };
      const ar = { ...armar, ports: ARMAR_PORTS, ufwPublicPorts: ["2011/udp", "17787/udp"] };
      expect(apply(installStep(vh).step).status).toBe(0);
      expect(apply(installStep(ar).step).status).toBe(0);
      // A ports helper an earlier plan of the first game left.
      h.write(linuxGsmPortsHelperPath("valheim"), HELPER);
      const armarRules = [
        "ufw allow 2011/udp comment 'opscrew-game-port armar'",
        "ufw allow 17787/udp comment 'opscrew-game-port armar'",
      ];
      expect(rules()).toEqual([
        shared,
        "ufw allow 2466/udp comment 'opscrew-game-port valheim'",
        "ufw allow 2467/udp comment 'opscrew-game-port valheim'",
        ...armarRules,
      ]);
      const current = await inspect(valheim);
      expect(current.ufwOwn).toEqual(["2466/udp", "2467/udp"]);
      const [removal] = planLinuxGsm({ app: "valheim", enabled: false, current }).steps;
      if (!removal) throw new Error("Expected a removal step");
      expect(removal.state).toBe("change");
      const scripts = linuxGsmStepScripts(removal);
      expect(run(scripts.check).stdout).toContain("state=change");
      const result = run(scripts.apply);
      expect(result.status, result.stderr).toBe(0);
      expect(rules()).toEqual([shared, ...armarRules]);
      expect(h.exists(linuxGsmPortsHelperPath("valheim"))).toBe(false);
      expect(run(scripts.verify).status).toBe(0);
      expect(run(scripts.check).stdout).toContain("state=in-place");
      // The second game keeps its helper, its rules and its service.
      expect(h.read(linuxGsmPortsHelperPath("armar"))).toBe(HELPER);
      expect(run(linuxGsmStepScripts(installStep(ar).step).check).stdout).toContain(
        "state=in-place",
      );
    });

    /** Valheim's game migration from `fromRuntime` (092): the same public ports on both sides. */
    const migration = (fromRuntime: "docker" | "linuxgsm"): GameMigrateStepParams => {
      const docker = "/srv/apps/valheim/game-data/data";
      const native = "/srv/gamesrv/valheim";
      return {
        app: "valheim",
        environment: "prod",
        id: "m-20261217-1a2b3c",
        phase: fromRuntime === "linuxgsm" ? "purge-source" : "release",
        fromRuntime,
        toRuntime: fromRuntime === "docker" ? "linuxgsm" : "docker",
        fromRoot: fromRuntime === "docker" ? docker : native,
        toRoot: fromRuntime === "docker" ? native : docker,
        serverScript: "vhserver",
        dockerImageDigest: `sha256:${"a".repeat(64)}`,
        dockerServices: "app opscrew-game-agent",
        carried: "serverfiles",
        publicPorts: "2456/udp 2457/udp",
      };
    };
    /** The native source's removal in a native -> Docker `--finish` plan. */
    const finishRemoval = (current: LinuxGsmFacts): HostStep => {
      const finish = planGameMigrateFinish(migration("linuxgsm"), { currentLinuxGsm: current });
      const removal = finish.steps.find((step) => step.id === "linuxgsm");
      if (!removal) throw new Error("Expected the native source's removal");
      expect(removal.params).toEqual({
        app: "valheim",
        remove: true,
        purgeData: true,
        retainPorts: "2456/udp 2457/udp",
      });
      // The purge looks for the game user's files in /tmp: none here.
      h.stub("find", "exit 0");
      return removal;
    };
    const ufwCalls = () => h.calls().filter((call) => /^ufw (allow|--force)/.test(call));

    it("keeps the Docker game server's ports after a native -> Docker finish on the user's own server (092)", async () => {
      installGame("valheim", "vhserver");
      // On the user's own server the host plan's ufw step allows the app's public ports.
      const ownServer = [
        "ufw allow 22/tcp",
        "ufw allow 2456/udp comment 'opscrew-public-port'",
        "ufw allow 2457/udp comment 'opscrew-public-port'",
      ];
      h.write(RULES, `${ownServer.join("\n")}\n`);
      const current = await inspect(valheim);
      expect(current.ufwOwn).toEqual([]);
      const removal = finishRemoval(current);
      h.clearCalls();
      const result = run(linuxGsmStepScripts(removal).apply);
      expect(result.status, result.stderr).toBe(0);
      expect(ufwCalls()).toEqual([]);
      expect(rules()).toEqual(ownServer);
    });

    it("keeps a rule ufw holds once for the game and the Docker game server after a finish on a server OpsCrew created, relabelled", async () => {
      installGame("valheim", "vhserver");
      // ufw keys a rule by its port and protocol: the game's 2456/udp is the Docker server's too.
      const owner = "ufw allow 2457/udp comment 'the owner'";
      h.write(
        RULES,
        `${[
          "ufw allow 22/tcp",
          "ufw allow 2456/udp comment 'opscrew-game-port valheim'",
          owner,
          "ufw allow 2458/udp comment 'opscrew-game-port valheim'",
        ].join("\n")}\n`,
      );
      const current = await inspect(valheim);
      expect(current.ufwOwn).toEqual(["2456/udp", "2458/udp"]);
      const removal = finishRemoval(current);
      h.clearCalls();
      const scripts = linuxGsmStepScripts(removal);
      const result = run(scripts.apply);
      expect(result.status, result.stderr).toBe(0);
      // Relabelled in place, never deleted; the game's other rule goes; the owner's stays.
      expect(ufwCalls()).toEqual([
        "ufw allow 2456/udp comment opscrew-public-port",
        "ufw --force delete allow 2458/udp",
      ]);
      expect(rules()).toEqual([
        "ufw allow 22/tcp",
        owner,
        "ufw allow 2456/udp comment 'opscrew-public-port'",
      ]);
      // userdel removed the game's user.
      h.stub("id", "exit 1");
      const verify = run(scripts.verify);
      expect(verify.status, verify.stderr).toBe(0);
      expect(verify.stderr).not.toContain("warning");
      const after = await inspect(valheim);
      expect(after.ufwOwn).toEqual([]);
      expect(after.ufwOpen).toEqual(["22/tcp", "2457/udp", "2456/udp"]);
      expect(linuxGsmInstalled(after)).toBe(false);
    });

    it("passes verify with a warning when ufw skips the relabel of a kept rule, and never deletes it", async () => {
      installGame("valheim", "vhserver");
      h.write(
        RULES,
        `${[
          "ufw allow 22/tcp",
          "ufw allow 2456/udp comment 'opscrew-game-port valheim'",
          "ufw allow 2458/udp comment 'opscrew-game-port valheim'",
        ].join("\n")}\n`,
      );
      h.write("/state/ufw-skips", "");
      const removal = finishRemoval(await inspect(valheim));
      h.clearCalls();
      const scripts = linuxGsmStepScripts(removal);
      const result = run(scripts.apply);
      expect(result.status, result.stderr).toBe(0);
      // ufw left 2456/udp as it was, under the game's comment: still allowed, never deleted.
      expect(ufwCalls()).toEqual([
        "ufw allow 2456/udp comment opscrew-public-port",
        "ufw --force delete allow 2458/udp",
      ]);
      expect(rules()).toEqual([
        "ufw allow 22/tcp",
        "ufw allow 2456/udp comment 'opscrew-game-port valheim'",
      ]);
      // userdel removed the game's user.
      h.stub("id", "exit 1");
      const verify = run(scripts.verify);
      expect(verify.status, verify.stderr).toBe(0);
      expect(verify.stderr).toContain(
        "opscrew: warning: ufw still allows 2456/udp under the comment opscrew-game-port valheim",
      );
      // A port the removal doesn't keep, still under the game's comment, fails it.
      h.write(
        RULES,
        `${rules().join("\n")}\nufw allow 2458/udp comment 'opscrew-game-port valheim'\n`,
      );
      const left = run(scripts.verify);
      expect(left.status).toBe(5);
      expect(left.stderr).toContain(
        "ufw still has rules under the comment opscrew-game-port valheim",
      );
    });

    it("keeps the Docker source's ports, which the native cutover allowed, on a Docker -> native rollback (092)", async () => {
      installGame("valheim", "vhserver");
      const others = [
        "ufw allow 22/tcp",
        "ufw allow 2466/udp comment 'opscrew-game-port valheim2'",
      ];
      h.write(RULES, `${others.join("\n")}\n`);
      // The cutover's native destination allows its public ports under its own comment (094).
      expect(
        apply(installStep({ ...valheim, ufwPublicPorts: ["2456/udp", "2457/udp"] }).step).status,
      ).toBe(0);
      expect(rules()).toEqual([
        ...others,
        "ufw allow 2456/udp comment 'opscrew-game-port valheim'",
        "ufw allow 2457/udp comment 'opscrew-game-port valheim'",
      ]);
      const [removal] = planGameMigrateRollback(migration("docker")).steps;
      if (!removal) throw new Error("Expected the native destination's removal");
      expect(removal.params).toEqual({
        app: "valheim",
        remove: true,
        retainPorts: "2456/udp 2457/udp",
      });
      const scripts = linuxGsmStepScripts(removal);
      expect(run(scripts.check).stdout).toContain("state=change");
      h.clearCalls();
      const result = run(scripts.apply);
      expect(result.status, result.stderr).toBe(0);
      expect(ufwCalls()).toEqual([
        "ufw allow 2456/udp comment opscrew-public-port",
        "ufw allow 2457/udp comment opscrew-public-port",
      ]);
      expect(rules()).toEqual([
        ...others,
        "ufw allow 2456/udp comment 'opscrew-public-port'",
        "ufw allow 2457/udp comment 'opscrew-public-port'",
      ]);
      expect(run(scripts.verify).status).toBe(0);
      expect(run(scripts.check).stdout).toContain("state=in-place");
      expect((await inspect(valheim)).ufwOwn).toEqual([]);
    });

    it("matches the game's own comment whole: removing foo never touches foo2's rules", async () => {
      installGame("valheim", "vhserver");
      const others = [
        "ufw allow 2466/udp comment 'opscrew-game-port valheim2'",
        "ufw allow 2476/udp comment 'opscrew-game-port valheim-2'",
        "ufw allow 2486/udp comment 'opscrew-game-port valheim extra'",
        "ufw allow 2496/udp comment 'xopscrew-game-port valheim'",
        "ufw allow 2506/udp",
      ];
      const own = "ufw allow 2456/udp comment 'opscrew-game-port valheim'";
      h.write(RULES, `${[own, ...others].join("\n")}\n`);
      const current = await inspect(valheim);
      expect(current.ufwOwn).toEqual(["2456/udp"]);
      // The teardown reads the same rules from the server's facts.
      const facts = (lines: readonly string[]) =>
        ({
          firewall: {
            ufw: "active",
            ufwRules: parseUfwAdded(lines.join("\n")),
            ufwDefaults: null,
            foreign: [],
          },
        }) as unknown as HostFacts;
      expect(linuxGsmTeardownStep(facts(others), "valheim", false)).toBeUndefined();
      expect(linuxGsmTeardownStep(facts([own, ...others]), "valheim", false)?.state).toBe("change");
      const [removal] = planLinuxGsm({ app: "valheim", enabled: false, current }).steps;
      if (!removal) throw new Error("Expected a removal step");
      const scripts = linuxGsmStepScripts(removal);
      h.clearCalls();
      expect(run(scripts.apply).status).toBe(0);
      expect(ufwCalls()).toEqual(["ufw --force delete allow 2456/udp"]);
      expect(rules()).toEqual(others);
      expect(run(scripts.verify).status).toBe(0);
    });
  },
);
