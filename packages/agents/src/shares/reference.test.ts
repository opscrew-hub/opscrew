import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { resolveProjectPaths } from "@opscrew/core";
import { describe, expect, it } from "vitest";
import { readOwnServer, recordOwnServer } from "../shared/server-record";
import {
  createTestPhaseDeps,
  ED25519_FINGERPRINT,
  SERVER_IPV4,
  type SharedServerProject,
  sharedServerProject,
} from "../testing";
import { exportFacts } from "./facts";
import {
  firstAppFolderNeeded,
  firstAppPaths,
  hasFirstAppFolder,
  isForeignPath,
  isPathHere,
  readShares,
  requireFirstAppHere,
} from "./reference";

/** A first app's folder as another computer recorded it: the other system's path, then this one's. */
const OTHER_COMPUTERS = [
  process.platform === "win32" ? "/home/you/code/shop" : "D:\\apps\\shop",
  process.platform === "win32"
    ? "D:\\opscrew-no-such-folder\\shop"
    : "/opscrew-no-such-folder/shop",
];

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
    await mkdir(root, { recursive: true });
    const paths = firstAppPaths(deps.paths, { root, environment: "prod" });
    expect(paths).toEqual(resolveProjectPaths(root, { env: { OPSCREW_HOME: deps.paths.homeDir } }));
    expect(paths.files.deployKey.startsWith(deps.paths.homeDir)).toBe(true);
  });

  it("takes the first app's app key and environment", async () => {
    const deps = await createTestPhaseDeps();
    const root = join(deps.paths.root, "elsewhere", "shop");
    await mkdir(root, { recursive: true });
    const paths = firstAppPaths(deps.paths, { root, app: "admin", environment: "staging" });
    expect(paths.app).toBe("admin");
    expect(paths.environment).toBe("staging");
    expect(paths.files.plan).toBe(
      join(root, "opscrew", "apps", "admin", "environments", "staging", "plan.yaml"),
    );
  });
});

describe("a first app's folder that isn't on this computer, as in CI (#783)", () => {
  it("tells this system's full paths from the other's", () => {
    for (const path of ["D:\\apps\\shop", "d:/apps/shop", "\\\\nas\\apps\\shop"]) {
      expect([path, isPathHere(path, "win32"), isPathHere(path, "linux")]).toEqual([
        path,
        true,
        false,
      ]);
      expect([isForeignPath(path, "win32"), isForeignPath(path, "linux")]).toEqual([false, true]);
    }
    for (const path of ["/home/you/shop", "/Users/you/shop"]) {
      expect([path, isPathHere(path, "win32"), isPathHere(path, "linux")]).toEqual([
        path,
        false,
        true,
      ]);
      expect([isForeignPath(path, "win32"), isForeignPath(path, "linux")]).toEqual([true, false]);
    }
  });

  it("takes a path below the current folder for no system's", () => {
    expect([isForeignPath("../shop", "win32"), isForeignPath("../shop", "linux")]).toEqual([
      false,
      false,
    ]);
  });

  it.each(OTHER_COMPUTERS)(
    "reads the record with %s, and stops only what needs the folder",
    async (root) => {
      const { deps, own } = await sharedServerProject();
      // As the recovery copy brings it: the file another system wrote, restored as it is.
      const file = join(deps.paths.stateDir, "server.json");
      const record = JSON.parse(await readFile(file, "utf8"));
      record.own = { ...record.own, shares: { root, environment: "prod" } };
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify(record));

      const ref = await readShares(deps.paths);
      expect(ref).toEqual({ root, environment: "prod" });
      expect((await readOwnServer(deps.paths))?.host).toBe(own.host);
      if (ref === undefined || "facts" in ref) throw new Error("expected a folder");
      expect(hasFirstAppFolder(ref)).toBe(false);
      const stop = {
        code: "PHASE_PRECONDITION",
        message:
          "This command needs the repository folder of the app whose server this app shares, and that folder isn't on this computer: it checks there that the two apps fit together. Nothing was changed.",
        hint: expect.stringContaining("`opscrew shares export`"),
      };
      expect(() => firstAppPaths(deps.paths, ref)).toThrow(expect.objectContaining(stop));
      await expect(requireFirstAppHere(deps.paths)).rejects.toMatchObject(stop);
    },
  );

  it("lets a command go on with the folder here, or with no first app", async () => {
    const { deps } = await sharedServerProject();
    await expect(requireFirstAppHere(deps.paths)).resolves.toBeUndefined();
    await expect(requireFirstAppHere((await createTestPhaseDeps()).paths)).resolves.toBeUndefined();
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
