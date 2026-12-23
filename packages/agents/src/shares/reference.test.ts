import { join } from "node:path";
import { resolveProjectPaths } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { recordOwnServer } from "../shared/server-record";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  SERVER_IPV4,
  type SharedServerProject,
  sharedServerProject,
} from "../testing";
import { exportFacts } from "./facts";
import { firstAppFolderNeeded, firstAppPaths, readShares } from "./reference";

/** The server's facts of the first app, as its project exports them. */
function factsOf(project: SharedServerProject) {
  return exportFacts({ ...project.deps, paths: project.first });
}

describe("readShares", () => {
  it("reads the first app's reference from this app's own server record", async () => {
    const { deps, ref } = await sharedServerProject();
    expect(await readShares(deps.paths)).toEqual(ref);
  });

  it("is undefined for an app on a server of its own", async () => {
    const deps = await createTestPhaseDeps();
    expect(await readShares(deps.paths)).toBeUndefined();
    await recordOwnServer(deps.paths, {
      host: SERVER_IPV4,
      user: "root",
      agent: true,
      reachable: true,
    });
    expect(await readShares(deps.paths)).toBeUndefined();
  });

  it("reads the server's facts the app keeps in place of the first app's folder", async () => {
    const project = await sharedServerProject();
    const facts = await factsOf(project);
    await recordOwnServer(project.deps.paths, {
      ...project.own,
      hostKey: ED25519_FINGERPRINT,
      shares: { facts },
      joined: true,
    });
    expect(await readShares(project.deps.paths)).toEqual({ facts });
  });
});

describe("firstAppPaths", () => {
  it("lays out the first app's repository as every phase does, with this computer's OpsCrew home", async () => {
    const deps = await createTestPhaseDeps();
    const root = join(deps.paths.root, "elsewhere", "shop");
    const paths = firstAppPaths(deps.paths, { root, environment: "prod" });
    expect(paths).toEqual(resolveProjectPaths(root, { env: { OPSCREW_HOME: deps.paths.homeDir } }));
    expect(paths.files.deployKey.startsWith(deps.paths.homeDir)).toBe(true);
  });

  it("takes the first app's app key and environment", async () => {
    const deps = await createTestPhaseDeps();
    const root = join(deps.paths.root, "elsewhere", "shop");
    const paths = firstAppPaths(deps.paths, { root, app: "admin", environment: "staging" });
    expect(paths.app).toBe("admin");
    expect(paths.environment).toBe("staging");
    expect(paths.files.plan).toBe(
      join(root, "opscrew", "apps", "admin", "environments", "staging", "plan.yaml"),
    );
  });
});

describe("firstAppFolderNeeded", () => {
  it("says the command needs the first app's folder, names that app, and changes nothing", async () => {
    const project = await sharedServerProject();
    const error = firstAppFolderNeeded(
      { facts: await factsOf(project) },
      "Moving admin beside another app",
      "Run it on a computer that has that folder.",
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        'Moving admin beside another app needs the repository folder of "shop" on this computer, and this app knows the server of "shop" only from the server\'s facts. Nothing was changed.',
      hint: "Run it on a computer that has that folder.",
    });
    expect(error.message).not.toContain(SERVER_IPV4);
  });
});
