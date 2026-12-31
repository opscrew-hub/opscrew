import {
  LINUXGSM_FIRST_PASSWORD_SETTINGS,
  type LinuxGsmFacts,
  planLinuxGsm,
} from "@opscrew/connector-ssh-host";
import { TOOLS } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  LINUXGSM_FIRST_PASSWORDS,
  LINUXGSM_RCON_GAMES,
} from "@opscrew/plan-schema";
import { GAME_RCON_SCRIPT } from "@opscrew/server-agent";
import { describe, expect, it } from "vitest";
import { recordServerAddress } from "../shared";
import { createProject, createTestPhaseDeps, ownPlan, SERVER_IPV4, testPlan } from "../testing";
import snapshot from "./__fixtures__/linuxgsm-preset-passwords.json";
import { firstPasswordCheck, firstPasswordChecks, firstPasswordNote } from "./first-password";
import { cloudLinuxGsmPlan } from "./linuxgsm";

function gamePlan(serverScript: string, base: DeployPlan = testPlan()): DeployPlan {
  return DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { runtime: "linuxgsm", linuxgsm: { serverScript } },
  });
}
const noteOf = (plan: DeployPlan, facts: Partial<LinuxGsmFacts>) => {
  const current = facts as LinuxGsmFacts;
  const host = cloudLinuxGsmPlan(plan, current);
  if (host === undefined) throw new Error("Expected a host plan");
  return firstPasswordNote(plan, current, host);
};

describe("the games with a public first password", () => {
  /**
   * The fixture is read from the pinned release's own files. After a bump of `TOOLS.linuxgsm`,
   * write it again: for each `lgsm/config-default/config-lgsm/<script>/_default.cfg` at the new
   * commit, the settings with the value CHANGE_ME. Read the files, never run them.
   */
  it("are exactly those of the LinuxGSM release OpsCrew installs", () => {
    expect(TOOLS.linuxgsm.url).toBe(
      `https://raw.githubusercontent.com/${snapshot.repo}/${snapshot.commit}/linuxgsm.sh`,
    );
    expect(snapshot.games).toBeGreaterThan(140);
    const settings = Object.entries(snapshot.preset).map(([script, names]) => [script, names[0]]);
    expect(Object.values(snapshot.preset).every((names) => names.length === 1)).toBe(true);
    expect([...LINUXGSM_FIRST_PASSWORD_SETTINGS]).toEqual(settings);
    expect([...LINUXGSM_FIRST_PASSWORDS]).toEqual(settings);
  });

  it("knows the block the agent writes RCON's settings in", () => {
    const [step] = planLinuxGsm({
      app: "rust",
      enabled: true,
      serverScript: "rustserver",
      linuxgsmUrl: TOOLS.linuxgsm.url,
      linuxgsmSha256: TOOLS.linuxgsm.sha256,
    }).steps;
    expect(step?.params.firstPassword).toBe("written");
    const line = "# OpsCrew writes these for the game's RCON. Don't change them.";
    expect(GAME_RCON_SCRIPT).toContain(line);
    // RCON's own password is the same setting, so its block decides for these three.
    for (const script of ["rustserver", "fctrserver", "inssserver"]) {
      expect(JSON.stringify(LINUXGSM_RCON_GAMES[script])).toContain("/rconpassword");
    }
  });
});

describe("provision's note", () => {
  it("says for each game what the password opens and where to read it, by kind of server", () => {
    for (const [script, setting] of LINUXGSM_FIRST_PASSWORD_SETTINGS) {
      const note = noteOf(gamePlan(script), {});
      expect(note).toContain(`a ${setting} that everybody can look up`);
      expect(note).toContain(`cat /config/secrets-${script}.cfg`);
      expect(note).not.toContain("takes no rights back");
    }
    const own = gamePlan("pzserver", ownPlan({ domain: null, postgres: false }));
    const note = noteOf(own, { firstPassword: "preset", gameFilesPresent: true });
    expect(note).toContain(
      `sudo cat /srv/gamesrv/${own.app.name}/lgsm/config-lgsm/pzserver/secrets-pzserver.cfg`,
    );
    expect(note).toContain("again at every start");
    expect(note).toContain("check the game's list of admins");
  });

  it("says what OpsCrew leaves alone, and nothing for a set password or another game", () => {
    expect(noteOf(gamePlan("pzserver"), { firstPassword: "set" })).toBeUndefined();
    expect(noteOf(gamePlan("vhserver"), {})).toBeUndefined();
    expect(noteOf(gamePlan("ns2server"), { firstPassword: "empty" })).toContain(
      "or empty, the server",
    );
    expect(noteOf(gamePlan("ns2server"), { firstPassword: "placeholder" })).toContain(
      "OpsCrew leaves it",
    );
    expect(noteOf(gamePlan("ns2server"), { firstPassword: "unclear" })).toContain(
      "couldn't tell whether",
    );
  });
});

describe("verify's check", () => {
  const plan = gamePlan("pzserver");
  it.each([
    [{ firstPassword: "preset" }, "warn", "anyone can look it up"],
    [{ firstPassword: "set", firstPasswordRunning: true }, "warn", "still runs with"],
    [{ firstPassword: "empty" }, "warn", "is empty"],
    [{ firstPassword: "placeholder" }, "warn", "others can guess it"],
    [{ firstPassword: "unclear" }, "warn", "couldn't tell"],
    // A restart changes nothing for these two, so the advice stays the file's.
    [{ firstPassword: "placeholder", firstPasswordRunning: true }, "warn", "others can guess it"],
    [{ firstPassword: "unclear", firstPasswordRunning: true }, "warn", "couldn't tell"],
    [{ firstPassword: "set" }, "pass", "neither LinuxGSM's public one nor empty"],
  ] as const)("reads %j as %s", (facts, status, words) => {
    const check = firstPasswordCheck(plan, facts, " --env staging");
    expect(check).toMatchObject({ id: "game-first-password", status });
    expect(check?.message).toContain(words);
    if (facts.firstPassword === "unclear") {
      expect(check?.remediation).toContain("must be able to read them");
    }
    if (facts.firstPassword === "preset" || facts.firstPassword === "empty") {
      expect(check?.remediation).toContain("opscrew provision --env staging");
      expect(check?.remediation).toContain("check the game's list of admins");
    }
  });

  it("looks at the server read-only, and only for these games", async () => {
    const project = await createProject(plan);
    const deps = await createTestPhaseDeps({ root: project.root });
    await recordServerAddress(deps.paths, { ipv4: SERVER_IPV4 });
    const inputs: string[] = [];
    let exitCode = 0;
    const options = {
      flag: "",
      remote: (host: string) => ({
        host,
        run: async (command: string, opts?: { input?: string }) => {
          inputs.push(`${command}\n${opts?.input ?? ""}`);
          return { exitCode, stdout: "user=present\nfirst_password=preset\n", stderr: "" };
        },
      }),
    };
    expect(await firstPasswordChecks(deps, gamePlan("vhserver"), options)).toEqual([]);
    expect(inputs).toEqual([]);
    expect(await firstPasswordChecks(deps, plan, options)).toMatchObject([{ status: "warn" }]);
    expect(inputs.join("\n")).toContain("first_state");
    exitCode = 1;
    const [failed] = await firstPasswordChecks(deps, plan, options);
    expect(failed).toMatchObject({ status: "warn" });
    expect(failed?.message).toContain("couldn't check");
  });
});
