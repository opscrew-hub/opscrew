import { createHash } from "node:crypto";
import { type LinuxGsmFacts, renderLinuxGsmUnit } from "@opscrew/connector-ssh-host";
import { TOOLS } from "@opscrew/iac-templates";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { cloudLinuxGsmPlan } from "../provision/linuxgsm";
import { ensureDeployKey, recordServerAddress } from "../shared";
import { createProject, createTestPhaseDeps, SERVER_IPV4, testPlan } from "../testing";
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
 * What inspection reports of a game server installed as provision installs it: on a server OpsCrew
 * created, the game's public ports open in ufw under its own comment (094, Q4).
 */
function healthy(plan: DeployPlan): LinuxGsmFacts {
  const params = cloudLinuxGsmPlan(plan, undefined)?.steps[0]?.params;
  const ufw = params?.ufwPublicPorts;
  return {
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
    let stdout = printed({ ...healthy(plan), unitEnabled: false });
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
    // An app that is no game server is never read.
    commands.length = 0;
    expect(await linuxGsmDrift(deps, testPlan(), services, notes)).toEqual([]);
    expect(commands).toEqual([]);
  });
});
