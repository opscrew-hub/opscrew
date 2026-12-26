import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RemoteExec } from "@opscrew/contracts";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { gamePlan } from "../shares/__fixtures__/first-apps";
import { createTestPhaseDeps, ownPlan, testPlan } from "../testing";
import { docker32BitChecks } from "../verify/docker-32bit";
import {
  checkDockerFor32Bit,
  dockerVersionOver,
  isDockerGame,
  PORTAINER_DOCKER_HINT,
} from "./docker-32bit";

const asGame = (base: DeployPlan) =>
  DeployPlanSchema.parse({
    ...base,
    deploy: { ...base.deploy, strategy: "recreate" },
    gameServer: { runtime: "docker" },
  });
const tunnelDown = async (): Promise<never> => {
  throw new Error("this computer's tunnel looks down");
};
const where = { where: "Your server", command: "opscrew provision" };

/** What the check says for `plan`, in a project whose `opscrew/declared.yaml` holds `declared`. */
async function look(plan: DeployPlan, version: string, hint?: string, declared?: string) {
  const deps = await project(declared);
  await checkDockerFor32Bit(deps, plan, version, {
    ...where,
    ...(hint === undefined ? {} : { hint }),
  });
  return deps.reporter.text();
}

async function project(declared?: string) {
  const deps = await createTestPhaseDeps({});
  if (declared !== undefined) {
    await mkdir(dirname(deps.paths.files.declared), { recursive: true });
    await writeFile(deps.paths.files.declared, declared);
  }
  return deps;
}
const DOCKER_GAME = "schemaVersion: 1\ngame:\n  runtime: docker\n  console: attach\n";
const NATIVE_GAME =
  "schemaVersion: 1\ngame:\n  runtime: linuxgsm\n  linuxgsm:\n    serverScript: armarserver\n";

describe("Docker 29.4.2 (#653)", () => {
  it("tells a game in Docker from a native one and from another app", async () => {
    const deps = await project();
    expect(await isDockerGame(deps, asGame(testPlan()))).toBe(true);
    expect(await isDockerGame(deps, gamePlan())).toBe(false);
    expect(await isDockerGame(deps, testPlan())).toBe(false);
  });

  it("takes a game from declared.yaml while the plan has no gameServer, as at a first deploy", async () => {
    const game = async (declared: string, plan = testPlan()) =>
      isDockerGame(await project(declared), plan);
    expect(await game(DOCKER_GAME)).toBe(true);
    expect(await game("schemaVersion: 1\ngame:\n  console: attach\n")).toBe(true);
    expect(await game(NATIVE_GAME)).toBe(false);
    expect(await game("schemaVersion: 1\n")).toBe(false);
    // The plan's own block comes first, and a file that can't be read is no new error here.
    expect(await game(DOCKER_GAME, gamePlan())).toBe(false);
    expect(await game("schemaVersion: 1\nunknownField: 1\n")).toBe(false);
    await expect(look(testPlan(), "29.4.2", undefined, DOCKER_GAME)).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
    });
    expect(await look(testPlan(), "29.4.2", undefined, "game: [")).toContain("If your app's image");
  });

  it("stops a game with how to update, and never names an older version", async () => {
    await expect(look(asGame(testPlan()), "29.4.2")).rejects.toMatchObject({
      code: "PHASE_PRECONDITION",
      message: expect.stringMatching(/^Your server runs Docker 29\.4\.2.*Nothing was changed\.$/),
      hint: expect.stringMatching(
        /29\.4\.3 or newer.*--only-upgrade docker-ce.*opscrew provision/s,
      ),
    });
    await expect(look(asGame(testPlan()), "29.4.2", PORTAINER_DOCKER_HINT)).rejects.toThrow();
  });

  it("warns another app, and says nothing for a native game or another version", async () => {
    expect(await look(testPlan(), "29.4.2")).toMatch(
      /Your server runs Docker 29\.4\.2.*If your app's image has one/,
    );
    expect(await look(gamePlan(), "29.4.2")).toBe("");
    expect(await look(testPlan(), "29.4.3")).toBe("");
    expect(await look(asGame(testPlan()), "29.4.3")).toBe("");
  });

  it("verify warns with the command, and leaves every other version's checks as they were", async () => {
    const deps = await createTestPhaseDeps({});
    const shell =
      (answer: string, exitCode = 0) =>
      async (): Promise<RemoteExec> => ({
        host: "server",
        run: async () => ({ exitCode, stdout: `${answer}\n`, stderr: "" }),
      });
    const checks = (plan: DeployPlan, answer: string, exitCode?: number) =>
      docker32BitChecks(deps, plan, shell(answer, exitCode), " --env prod");
    expect(await checks(testPlan(), "29.4.2")).toMatchObject([
      { status: "warn", remediation: expect.stringContaining("apt-get install --only-upgrade") },
    ]);
    // Its own server's host plan does it.
    expect(await checks(asGame(ownPlan()), "29.4.2")).toMatchObject([
      {
        status: "warn",
        message: expect.stringContaining("SteamCMD"),
        remediation: expect.stringContaining("`opscrew provision --env prod`"),
      },
    ]);
    expect(await checks(asGame(testPlan()), "29.4.2")).toMatchObject([
      { remediation: expect.stringContaining("apt-get install --only-upgrade") },
    ]);
    expect(await checks(gamePlan(), "29.4.2")).toEqual([]);
    expect(await checks(testPlan(), "29.4.3")).toEqual([]);
    expect(await checks(testPlan(), "29.4.2", 1)).toEqual([]);
    expect(await docker32BitChecks(deps, testPlan(), async () => undefined, "")).toEqual([]);
    expect(await docker32BitChecks(deps, testPlan(), tunnelDown, "")).toEqual([]);
  });

  it("reads nothing, and never fails, on a server it can't connect to", async () => {
    const answers = (run: RemoteExec["run"]) => async () => ({ host: "server", run });
    const ok = { exitCode: 0, stdout: "29.4.2\n", stderr: "" };
    expect(await dockerVersionOver(answers(async () => ok))).toBe("29.4.2");
    expect(await dockerVersionOver(async () => undefined)).toBeUndefined();
    // Opening it fails, or the first command does.
    expect(await dockerVersionOver(tunnelDown)).toBeUndefined();
    expect(await dockerVersionOver(answers(tunnelDown))).toBeUndefined();
    expect(
      await dockerVersionOver(answers(async () => ({ ...ok, exitCode: 255 }))),
    ).toBeUndefined();
  });
});
