import { createHash } from "node:crypto";
import {
  type LinuxGsmFacts,
  linuxGsmPortsHelperPath,
  renderLinuxGsmUnit,
} from "@opscrew/connector-ssh-host";
import { TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { cloudLinuxGsmPlan } from "../provision/linuxgsm";
import { ensureDeployKey, recordOwnServer, recordServerAddress } from "../shared";
import {
  createProject,
  createTestPhaseDeps,
  ownPlan,
  SERVER_IPV4,
  sharedServerProject,
  testPlan,
} from "../testing";
import { AREA_TITLES } from "./host";
import { linuxGsmDifferences, linuxGsmDrift } from "./linuxgsm";

function gamePlan(runtime: "linuxgsm" | "docker"): DeployPlan {
  const base = testPlan();
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer:
      runtime === "docker"
        ? { runtime: "docker" }
        : { runtime: "linuxgsm", linuxgsm: { serverScript: "valheimserver" } },
  });
}

/**
 * A Valheim world with its ports (feature 094), moved by `offset`: `port` in LinuxGSM's settings
 * and, with `file`, a field of the game's own config file.
 */
function portedPlan(o: { offset?: number; file?: boolean; base?: DeployPlan } = {}): DeployPlan {
  const { offset = 0, file = false, base = testPlan({ postgres: false }) } = o;
  return DeployPlanSchema.parse({
    ...base,
    app: {
      name: base.app.name,
      healthCheck: { kind: "process" },
      publicPorts: [
        { port: 2456 + offset, protocol: "udp" },
        { port: 2457 + offset, protocol: "udp" },
      ],
      env: [],
    },
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: {
      runtime: "linuxgsm",
      linuxgsm: {
        serverScript: "vhserver",
        memoryMb: 2048,
        diskGb: 8,
        ports: [
          {
            name: "game",
            protocol: "udp",
            default: 2456,
            set: [
              { lgsm: "port" },
              ...(file ? [{ file: "world.json", format: "json", pointer: "/port" }] : []),
            ],
          },
          { name: "query", protocol: "udp", default: 2457, set: "derived" },
        ],
        ...(offset === 0 ? {} : { portOffset: offset }),
      },
    },
  });
}

/**
 * What inspection reports of a game server installed as provision installs it: on a server OpsCrew
 * created, the game's public ports open in ufw under its own comment (094, Q4).
 */
function healthy(plan: DeployPlan): LinuxGsmFacts {
  const params = cloudLinuxGsmPlan(plan, undefined)?.steps[0]?.params;
  const ufw = params?.ufwPublicPorts;
  return {
    ...(params?.portVariables === undefined ? {} : { portsBlock: "in-place" as const }),
    ...(params?.portFiles === undefined
      ? {}
      : {
          portsFiles: "in-place" as const,
          portsHelperSha256: String(params.portsHelperSha256),
          portsHelperStat: "0:0:755",
        }),
    ...(typeof ufw === "string" ? { ufwOpen: ufw.split(" "), ufwOwn: ufw.split(" ") } : {}),
    userPresent: true,
    userIds: "1001:1001",
    homePresent: true,
    homeStat: "1001:1001:750",
    tmuxDirPresent: true,
    tmuxDirStat: "1001:1001:700",
    envPresent: false,
    linuxgsmSha256: TOOLS.linuxgsm.sha256,
    serverScriptPresent: true,
    gameFilesPresent: true,
    unitSha256: String(params?.unitSha256),
    journalHelperSha256: String(params?.journalHelperSha256),
    journalSudoersSha256: String(params?.journalSudoersSha256),
    journalHelperStat: "0:0:755",
    journalSudoersStat: "0:0:440",
    unitActive: true,
    unitEnabled: true,
    unitFailed: false,
  };
}

/** The inspection's output for `facts`, as the server prints it. */
function printed(facts: LinuxGsmFacts): string {
  return [
    `game_files=${facts.gameFilesPresent ? "present" : "absent"}`,
    `user=${facts.userPresent ? "present" : "absent"}`,
    `user_ids=${facts.userIds ?? ""}`,
    `linuxgsm_sha256=${facts.linuxgsmSha256 ?? ""}`,
    `home=${facts.homePresent ? "present" : "absent"}`,
    `home_stat=${facts.homeStat ?? ""}`,
    `tmux_dir=${facts.tmuxDirPresent ? "present" : "absent"}`,
    `tmux_dir_stat=${facts.tmuxDirStat ?? ""}`,
    `server_script=${facts.serverScriptPresent ? "present" : "absent"}`,
    `unit_sha256=${facts.unitSha256 ?? ""}`,
    `journal_helper_sha256=${facts.journalHelperSha256 ?? ""}`,
    `journal_sudoers_sha256=${facts.journalSudoersSha256 ?? ""}`,
    `journal_helper_stat=${facts.journalHelperStat ?? ""}`,
    `journal_sudoers_stat=${facts.journalSudoersStat ?? ""}`,
    `unit_active=${facts.unitActive ? "active" : "inactive"}`,
    `unit_enabled=${facts.unitEnabled ? "yes" : "no"}`,
    `unit_failed=${facts.unitFailed ? "yes" : "no"}`,
    ...(facts.unitReloadDue ? ["unit_reload=due"] : []),
    ...(facts.portsBlock === undefined ? [] : [`ports_block=${facts.portsBlock}`]),
    ...(facts.ufwOpen === undefined ? [] : [`ufw_open=${facts.ufwOpen.join(" ")} `]),
    ...(facts.ufwOwn === undefined ? [] : [`ufw_own=${facts.ufwOwn.join(" ")} `]),
  ].join("\n");
}

describe("bare-metal LinuxGSM drift (feature 082, #398)", () => {
  it("finds nothing on a server as provision left it", () => {
    const plan = gamePlan("linuxgsm");
    expect(linuxGsmDifferences(plan, healthy(plan))).toEqual([]);
  });

  it("names each part that changed since provision, which provision puts back", () => {
    const plan = gamePlan("linuxgsm");
    const changed: LinuxGsmFacts = {
      ...healthy(plan),
      homeStat: "0:0:755",
      unitSha256: "b".repeat(64),
      journalSudoersSha256: undefined,
      unitEnabled: false,
      unitReloadDue: true,
      envPresent: true,
    };
    const differences = linuxGsmDifferences(plan, changed);
    expect(differences.every((d) => d.area === "linuxgsm" && d.restoredByProvision)).toBe(true);
    expect(differences.every((d) => d.title === AREA_TITLES.linuxgsm)).toBe(true);
    const app = plan.app.name;
    expect(differences.map((d) => d.detail)).toEqual([
      `The folder /srv/gamesrv/${app} is missing, or not gamesrv-${app}'s with mode 750.`,
      `The systemd unit /etc/systemd/system/opscrew-gamesrv-${app}.service is missing or differs from opscrew/plan.yaml.`,
      `The read-only journal helper /usr/local/libexec/opscrew-linuxgsm-journal-${app} that \`opscrew logs\` runs, or its sudoers rule /etc/sudoers.d/opscrew-linuxgsm-journal-${app}, is missing or differs from opscrew/plan.yaml.`,
      `The service opscrew-gamesrv-${app}.service does not start at boot.`,
      `systemd hasn't read the newest files of the service opscrew-gamesrv-${app}.service yet.`,
      `The environment file an older version created (/etc/opscrew/gamesrv/${app}.env) is there.`,
    ]);
  });

  it("compares the unit with the private network's ordering for services on another server (093)", () => {
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
    const unit = (afterPrivateNetwork: boolean) =>
      sha256(
        renderLinuxGsmUnit({
          app: plan.app.name,
          serverScript: "armarserver",
          afterPrivateNetwork,
        }),
      );
    // A fresh install: the unit provision wrote starts the game after the private network.
    expect(linuxGsmDifferences(plan, { ...healthy(plan), unitSha256: unit(true) })).toEqual([]);
    // A unit without the ordering is drift, which provision puts back.
    const missing = linuxGsmDifferences(plan, { ...healthy(plan), unitSha256: unit(false) });
    expect(missing.map((d) => d.detail)).toEqual([
      `The systemd unit /etc/systemd/system/opscrew-gamesrv-${plan.app.name}.service is missing or differs from opscrew/plan.yaml.`,
    ]);
  });

  it("names a journal helper whose owner or mode changed (#398)", () => {
    const plan = gamePlan("linuxgsm");
    const app = plan.app.name;
    const detail = `The read-only journal helper /usr/local/libexec/opscrew-linuxgsm-journal-${app} is not root's with mode 755, or its sudoers rule /etc/sudoers.d/opscrew-linuxgsm-journal-${app} is not root's with mode 440.`;
    for (const changed of [
      { journalHelperStat: "0:0:777" },
      { journalSudoersStat: "1000:0:440" },
    ]) {
      const differences = linuxGsmDifferences(plan, { ...healthy(plan), ...changed });
      expect(differences.map((d) => d.detail)).toEqual([detail]);
    }
  });

  it("finds nothing on a healthy server whose game has ports, in LinuxGSM's settings and its own files (094)", () => {
    for (const plan of [portedPlan(), portedPlan({ offset: 10, file: true })]) {
      expect(linuxGsmDifferences(plan, healthy(plan))).toEqual([]);
    }
  });

  it("names the public ports ufw doesn't allow, and the ones it still allows for the game (094)", () => {
    const plan = portedPlan({ offset: 10 });
    const details = (changed: Partial<LinuxGsmFacts>) =>
      linuxGsmDifferences(plan, { ...healthy(plan), ...changed }).map((d) => d.detail);
    expect(details({ ufwOpen: ["22/tcp"], ufwOwn: [] })).toEqual([
      "The server's firewall (ufw) doesn't allow the game's public ports 2466/udp and 2467/udp, so players can't connect there.",
    ]);
    expect(details({ ufwOpen: ["22/tcp", "2466/udp"], ufwOwn: ["2466/udp"] })).toEqual([
      "The server's firewall (ufw) doesn't allow the game's public port 2467/udp, so players can't connect there.",
    ]);
    const open = ["2456/udp", "2466/udp", "2467/udp"];
    expect(details({ ufwOpen: open, ufwOwn: open })).toEqual([
      "The server's firewall (ufw) still allows 2456/udp for this game, which opscrew/plan.yaml no longer lists.",
    ]);
    // Another comment's rule for a port the plan doesn't list is not this game's.
    expect(details({ ufwOpen: open })).toEqual([]);
  });

  it("names a rule left once the plan lists no public port (094, FR-9416)", () => {
    const { publicPorts: _publicPorts, ...app } = portedPlan().app;
    const plan = DeployPlanSchema.parse({ ...gamePlan("linuxgsm"), app });
    expect(linuxGsmDifferences(plan, healthy(plan))).toEqual([]);
    const left = { ...healthy(plan), ufwOpen: ["2456/udp"], ufwOwn: ["2456/udp"] };
    expect(linuxGsmDifferences(plan, left).map((d) => d.detail)).toEqual([
      "The server's firewall (ufw) still allows 2456/udp for this game, which opscrew/plan.yaml no longer lists.",
    ]);
  });

  it("names a port setting, a port in the game's own files and the ports helper that differ (094)", () => {
    const plan = portedPlan({ offset: 10, file: true });
    const helper = linuxGsmPortsHelperPath(plan.app.name);
    const details = (changed: Partial<LinuxGsmFacts>) =>
      linuxGsmDifferences(plan, { ...healthy(plan), ...changed }).map((d) => d.detail);
    expect(details({ portsBlock: "change" })).toEqual([
      "The game's port settings in vhserver.cfg differ from opscrew/plan.yaml, which gives port=2466.",
    ]);
    expect(details({ portsFiles: "change" })).toEqual([
      "The game's ports in its own config files (world.json) differ from opscrew/plan.yaml.",
    ]);
    for (const changed of [
      { portsHelperSha256: "c".repeat(64) },
      { portsHelperStat: "1000:1000:755" },
      { portsHelperSha256: undefined, portsHelperStat: undefined, portsFiles: undefined },
    ]) {
      expect(details(changed)).toEqual([
        `The helper that writes the game's ports in its config files (${helper}) is missing, changed, or not root's with mode 755.`,
      ]);
    }
  });

  it("reports what blocks provision's plan of the game, with its next step (094, FR-9415)", () => {
    const plan = portedPlan();
    const [blocked, ...rest] = linuxGsmDifferences(plan, {
      ...healthy(plan),
      portsSecrets: ["port"],
    });
    expect(rest).toEqual([]);
    expect(blocked).toMatchObject({
      area: "server",
      title: "What OpsCrew found",
      restoredByProvision: false,
    });
    expect(blocked?.detail).toContain("secrets-vhserver.cfg in ");
    expect(blocked?.detail).toContain("Remove the port line from secrets-vhserver.cfg");
  });

  it("reports a bare-metal service left on a Docker game server's server, and nothing without one", () => {
    const plan = gamePlan("docker");
    const none: LinuxGsmFacts = {
      userPresent: false,
      homePresent: false,
      tmuxDirPresent: false,
      serverScriptPresent: false,
      unitActive: false,
    };
    expect(linuxGsmDifferences(plan, none)).toEqual([]);
    const left = linuxGsmDifferences(plan, { ...none, unitActive: true });
    expect(left).toEqual([
      {
        area: "linuxgsm",
        title: AREA_TITLES.linuxgsm,
        detail: `The bare-metal LinuxGSM service of "${plan.app.name}" (opscrew-gamesrv-${plan.app.name}.service) or its agent files are still on the server, though opscrew/plan.yaml no longer runs the game with LinuxGSM.`,
        restoredByProvision: true,
      },
    ]);
  });

  it("reads the server of a cloud game server as deploy through Docker, and notes when it can't", async () => {
    const plan = gamePlan("linuxgsm");
    const { root } = await createProject(plan);
    const deps = await createTestPhaseDeps({ root });
    await ensureDeployKey(deps.paths, deps.redactor);
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const commands: string[] = [];
    const inputs: string[] = [];
    let stdout = printed({ ...healthy(plan), unitEnabled: false });
    const services = {
      remote: (host: string) => ({
        host,
        run: async (command: string, options?: { input?: string | Uint8Array }) => {
          commands.push(command);
          inputs.push(String(options?.input ?? ""));
          return { exitCode: 0, stdout, stderr: "" };
        },
      }),
    };
    const notes: string[] = [];
    const differences = await linuxGsmDrift(deps, plan, services, notes);
    expect(differences.map((d) => d.detail)).toEqual([
      `The service opscrew-gamesrv-${plan.app.name}.service does not start at boot.`,
    ]);
    expect(notes).toEqual([]);
    // Root through the pinned helper image, never sudo.
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("docker");
    expect(commands[0]).not.toContain("sudo");

    stdout = printed(healthy(plan));
    expect(await linuxGsmDrift(deps, plan, services, notes)).toEqual([]);

    const failing = {
      remote: (host: string) => ({
        host,
        run: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
      }),
    };
    expect(await linuxGsmDrift(deps, plan, failing, notes)).toEqual([]);
    expect(notes).toEqual([
      `OpsCrew could not compare the bare-metal LinuxGSM game server on the server. OpsCrew could not inspect the bare-metal LinuxGSM setup for "${plan.app.name}".`,
    ]);
    // A game with ports (094): the inspection reads them, so an intact server has no difference.
    const ported = portedPlan();
    stdout = printed(healthy(ported));
    notes.length = 0;
    commands.length = 0;
    expect(await linuxGsmDrift(deps, ported, services, notes)).toEqual([]);
    expect(notes).toEqual([]);
    expect(inputs.at(-1)).toContain("echo ports_block=in-place");
    stdout = printed({ ...healthy(ported), ufwOpen: ["22/tcp"], ufwOwn: [] });
    expect((await linuxGsmDrift(deps, ported, services, notes)).map((d) => d.detail)).toEqual([
      "The server's firewall (ufw) doesn't allow the game's public ports 2456/udp and 2457/udp, so players can't connect there.",
    ]);
    // An app that is no game server is never read.
    commands.length = 0;
    expect(await linuxGsmDrift(deps, testPlan(), services, notes)).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("checks a second app's game on the server it shares, as deploy through Docker (094)", async () => {
    const shared = await sharedServerProject();
    const { deps, ref } = shared;
    const base = ownPlan({ domain: null, postgres: false });
    const plan = portedPlan({
      offset: 10,
      base: DeployPlanSchema.parse({
        ...base,
        app: { ...base.app, name: "world2" },
        target: { ...base.target, shares: { app: "shop", provider: "hetzner" } },
        observability: { check: { enabled: false } },
      }),
    });
    const key = await ensureDeployKey(deps.paths, deps.redactor);
    await recordOwnServer(deps.paths, {
      host: SERVER_IPV4,
      port: 22,
      user: "deploy",
      agent: false,
      keyPath: key.privateKeyFile,
      shares: ref,
    });
    const commands: string[] = [];
    let stdout = printed(healthy(plan));
    const services = {
      remote: (host: string) => ({
        host,
        run: async (command: string) => {
          commands.push(command);
          return { exitCode: 0, stdout, stderr: "" };
        },
      }),
    };
    const notes: string[] = [];
    expect(await linuxGsmDrift(deps, plan, services, notes)).toEqual([]);
    expect(notes).toEqual([]);
    expect(commands).toHaveLength(1);
    expect(commands[0]).toContain("docker");
    stdout = printed({ ...healthy(plan), unitEnabled: false, ufwOpen: ["22/tcp"], ufwOwn: [] });
    expect((await linuxGsmDrift(deps, plan, services, notes)).map((d) => d.detail)).toEqual([
      "The service opscrew-gamesrv-world2.service does not start at boot.",
      "The server's firewall (ufw) doesn't allow the game's public ports 2466/udp and 2467/udp, so players can't connect there.",
    ]);
  });

  it("reports drift when the Bedrock public-IP helper is missing or changed (#651)", () => {
    const base = ownPlan({ domain: null, postgres: false });
    const plan = DeployPlanSchema.parse({
      ...base,
      app: { ...base.app, name: "bedrock", publicPorts: [{ port: 19132, protocol: "udp" }] },
      deploy: { ...base.deploy, strategy: "recreate" },
      gameServer: {
        runtime: "linuxgsm",
        linuxgsm: { serverScript: "mcbserver" },
        agent: { enabled: false, console: "linuxgsm", allowedActions: ["status"] },
      },
      observability: { check: { enabled: false } },
    });
    const current = healthy(plan);
    const diffs = linuxGsmDifferences(plan, current);
    expect(diffs.map((d) => d.detail)).toContain(
      "The Bedrock public-IP helper /usr/local/libexec/opscrew-linuxgsm-public-ip-bedrock is missing, changed, or not root's with mode 755.",
    );
  });
});
