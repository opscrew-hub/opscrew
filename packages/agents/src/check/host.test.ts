import { checkKeyLine } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { CHECK_COMMAND, checkCommand, STANDBY_CHECK_COMMAND } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { createTestPhaseDeps, testPlan } from "../testing";
import { hasCheckKey, keyReadsControllers, keyReadsStandby, listsCheckKey } from "./host";
import { ensureCheckKey } from "./key";

/** A shell whose `cat ~/.ssh/authorized_keys` prints `keys`. */
function shell(keys: string): RemoteExec {
  return {
    run: async () => ({ exitCode: 0, stdout: keys, stderr: "" }),
  } as unknown as RemoteExec;
}

/** A plan without a PostgreSQL standby, and one with. */
const PLAIN = testPlan();
const REPLICATED: Pick<DeployPlan, "services"> = {
  services: [
    { kind: "postgres", name: "db", enabled: true, replica: { server: "standby" } },
  ] as unknown as DeployPlan["services"],
};

/** A plan with a scaling controller, on the same services. */
const CONTROLLED = {
  ...PLAIN,
  scaling: { crashLoopRollback: { restartThreshold: 3 } },
} as unknown as DeployPlan;
const BOTH = { ...CONTROLLED, ...REPLICATED } as DeployPlan;

describe("hasCheckKey", () => {
  it("finds only the repository's line with today's command, so an older OpsCrew's line is planned again", async () => {
    const deps = await createTestPhaseDeps();
    const key = await ensureCheckKey(deps.paths, deps.redactor);
    const line = checkKeyLine(key.publicKeyOpenSsh, "acme/shop");
    const old = `restrict,command="df -P -B1 /" ${key.publicKeyOpenSsh} opscrew-check:acme/shop`;
    expect(
      await hasCheckKey(
        deps,
        shell(`ssh-ed25519 AAAAdeploy deploy\n${line}\n`),
        key,
        "acme/shop",
        PLAIN,
      ),
    ).toBe(true);
    expect(await hasCheckKey(deps, shell(`${old}\n`), key, "acme/shop", PLAIN)).toBe(false);
    // Older lines (without controller alerts or without restore drills) are planned again too.
    const withoutController = line.replace(/ echo scheduled \$a controller .*done"/, ' done"');
    expect(withoutController).not.toBe(line);
    expect(await hasCheckKey(deps, shell(`${withoutController}\n`), key, "acme/shop", PLAIN)).toBe(
      false,
    );
    const snapshotsOnly = line.replace(/ echo scheduled \$a drill [^;]*;/, "");
    expect(snapshotsOnly).not.toBe(line);
    expect(await hasCheckKey(deps, shell(`${snapshotsOnly}\n`), key, "acme/shop", PLAIN)).toBe(
      false,
    );
    expect(await hasCheckKey(deps, shell(`${line}\n`), key, "acme/blog", PLAIN)).toBe(false);
  });

  it("wants the line that reads the standby for an app with one, and takes it for any app", async () => {
    const deps = await createTestPhaseDeps();
    const key = await ensureCheckKey(deps.paths, deps.redactor);
    const plain = shell(checkKeyLine(key.publicKeyOpenSsh, "acme/shop"));
    const standby = shell(checkKeyLine(key.publicKeyOpenSsh, "acme/shop", undefined, true));
    expect(keyReadsStandby(PLAIN)).toBe(false);
    expect(keyReadsStandby(REPLICATED)).toBe(true);
    expect(await hasCheckKey(deps, plain, key, "acme/shop", REPLICATED)).toBe(false);
    expect(await hasCheckKey(deps, standby, key, "acme/shop", REPLICATED)).toBe(true);
    expect(await hasCheckKey(deps, standby, key, "acme/shop", PLAIN)).toBe(true);
  });

  it("wants the line that reads the controllers' runs for an app with one, and takes it for any app", async () => {
    const deps = await createTestPhaseDeps();
    const key = await ensureCheckKey(deps.paths, deps.redactor);
    const line = (standby: boolean, controllers: boolean) =>
      shell(checkKeyLine(key.publicKeyOpenSsh, "acme/shop", undefined, standby, controllers));
    expect(keyReadsControllers(PLAIN)).toBe(false);
    expect(keyReadsControllers(CONTROLLED)).toBe(true);
    const has = (held: RemoteExec, plan: DeployPlan) =>
      hasCheckKey(deps, held, key, "acme/shop", plan);
    expect(await has(line(false, false), CONTROLLED)).toBe(false);
    expect(await has(line(true, false), CONTROLLED)).toBe(false);
    expect(await has(line(false, true), CONTROLLED)).toBe(true);
    expect(await has(line(true, true), CONTROLLED)).toBe(true);
    expect(await has(line(false, true), PLAIN)).toBe(true);
    expect(await has(line(false, true), BOTH)).toBe(false);
    expect(await has(line(true, true), BOTH)).toBe(true);
  });
});

describe("listsCheckKey", () => {
  it("asks an own server's keys for the form the plan needs", () => {
    const user = { exists: true, keyOnly: true, groups: [], keys: [] };
    const plain = { ...user, checkKeys: ["Acme/shop"] } as never;
    const standby = { ...user, checkKeys: ["acme/shop"], standbyCheckKeys: ["acme/shop"] } as never;
    expect(listsCheckKey(null, "acme/shop", PLAIN)).toBe(false);
    expect(listsCheckKey(plain, "acme/shop", PLAIN)).toBe(true);
    expect(listsCheckKey(plain, "acme/shop", REPLICATED)).toBe(false);
    expect(listsCheckKey(standby, "acme/shop", REPLICATED)).toBe(true);
    expect(listsCheckKey(standby, "acme/shop", PLAIN)).toBe(true);
    const runs = {
      ...user,
      checkKeys: ["acme/shop"],
      controllerCheckKeys: ["acme/shop"],
    } as never;
    expect(listsCheckKey(plain, "acme/shop", CONTROLLED)).toBe(false);
    expect(listsCheckKey(runs, "acme/shop", CONTROLLED)).toBe(true);
    expect(listsCheckKey(runs, "acme/shop", BOTH)).toBe(false);
  });
});

describe("the check's command", () => {
  it("is the same in check.mjs, which the server's own runner runs, as the check key's forced command", () => {
    expect(checkKeyLine("ssh-ed25519 AAAA", "acme/shop")).toBe(
      `restrict,command="${CHECK_COMMAND}" ssh-ed25519 AAAA opscrew-check:acme/shop`,
    );
    expect(checkKeyLine("ssh-ed25519 AAAA", "acme/shop", undefined, true)).toBe(
      `restrict,command="${STANDBY_CHECK_COMMAND}" ssh-ed25519 AAAA opscrew-check:acme/shop`,
    );
    for (const standby of [false, true]) {
      expect(checkKeyLine("ssh-ed25519 AAAA", "acme/shop", undefined, standby, true)).toBe(
        `restrict,command="${checkCommand(standby, true)}" ssh-ed25519 AAAA opscrew-check:acme/shop`,
      );
    }
  });
});
