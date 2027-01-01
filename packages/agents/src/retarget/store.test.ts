// #774: `retarget` with the deploy secrets on the app's own server (T12211, D12 to D14).
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { findExecutable, type OpsCrewError } from "@opscrew/core";
import { gitCryptKey, sealGitCrypt } from "@opscrew/core/testing";
import { type DeployPlan, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { beforeEach, describe, expect, it } from "vitest";
import { requireNewestStore } from "../provision/known-values";
import { keepStoreVersion, keptStoreVersions } from "../shared/secret-dates";
import { cliAnswer, FIRST_STORE_VERSION, OLD_IPV4, testPlan, withServerSecrets } from "../testing";
import { appValuesFile } from "../values/record";
import { caught, run } from "./__fixtures__/assert";
import { NEW_IPV4 } from "./__fixtures__/pairs";
import type { Kinds } from "./__fixtures__/runners";
import {
  noSecretAt,
  OLD_SET,
  ON_SERVER,
  type StoreMove,
  storedApp,
  storeMove,
} from "./__fixtures__/stores";
import { abortRetarget } from "./abort";
import { finishRetarget } from "./finish";
import { runRetarget } from "./run";
import { moveOf } from "./session";
import { deployStep } from "./steps";
import { refuseNoServerThere, requireSameStoreSetting } from "./store";

const APP_ENV = "OPSCREW_APP_ENV";
const abort = (h: StoreMove) =>
  abortRetarget(h.deps, { services: h.services, confirm: async () => true });

/** GitHub has no secret, and the old server's store is as it was. */
function untouched(h: Pick<StoreMove, "github" | "stores">) {
  noSecretAt(h.github);
  expect(h.stores.old.applied).toEqual([]);
  expect(h.stores.old.secrets).toEqual(OLD_SET);
  expect(h.stores.old.version).toBe(FIRST_STORE_VERSION);
}

/** No value of either store in what a user, a log or a plan sees. */
async function unsaid(h: Pick<StoreMove, "stores" | "handler" | "reporter" | "audit" | "paths">) {
  const shown = [
    JSON.stringify(h.handler.requests),
    h.reporter.text(),
    JSON.stringify(h.audit.entries),
    JSON.stringify(h.stores.next.applied.map(({ plan }) => plan)),
    await readFile(h.paths.files.plan, "utf8"),
  ].join("\n");
  const values = Object.values(h.stores.next.secrets ?? {}).flatMap((text) =>
    text.split("\n").map((line) => line.slice(line.indexOf("=") + 1)),
  );
  const secrets = values.filter((value) => value.length >= 20);
  expect(secrets.length).toBeGreaterThan(0);
  for (const value of secrets) expect(shown).not.toContain(value);
}

describe.skipIf(!findExecutable("git"))("the deploy secrets on the app's server in a move", () => {
  for (const kinds of [
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as Kinds[]) {
    it(`a script's hash the store used up moves no label, ${kinds.join(" to ")}`, async () => {
      const h = await storeMove(kinds);
      Object.assign(h.deps, { interactive: false });
      h.handler.answer = cliAnswer(() => h.cli);
      const stored = (await deployStep(h.session, {}))?.pendingPlanHash ?? "";
      // The run that writes the store, and the same command again after a dropped connection.
      for (let time = 0; time < 2; time++) {
        h.cli.approve = stored;
        h.session.approve = stored;
        const stop = await deployStep(h.session, {});
        expect(stop?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(stop?.pendingPlanHash).not.toBe(stored);
        expect(h.stores.next.applied).toHaveLength(1);
        expect(h.api.servers).toEqual(["old"]);
      }
    });
  }

  for (const kinds of [
    ["hetzner", "own"],
    ["own", "hetzner"],
  ] as Kinds[]) {
    describe(`from ${kinds[0]} to ${kinds[1]}`, () => {
      let h: StoreMove;
      beforeEach(async () => {
        h = await storeMove(kinds);
      });

      it("the new server's store is written after the marker and before the label moves", async () => {
        const order: string[] = [];
        h.stores.next.onApply = () => {
          const marked = h.events.some((e) => e.type === "remote" && e.op === "mark waiting");
          order.push(`${marked} ${h.api.who()}`);
        };
        expect(await deployStep(h.session, {})).toBeUndefined();
        expect(order).toEqual(["true old"]);
        expect(moveOf(h.session).step).toBe("deployed");
        expect(h.api.servers).toEqual(["old", "nobody", "new"]);
        expect(h.stores.next.secrets?.[APP_ENV]).toContain("SESSION_SECRET=");
        untouched(h);
        await unsaid(h);
        expect(await keptStoreVersions(h.paths)).toEqual([
          h.stores.next.version,
          FIRST_STORE_VERSION,
        ]);
      });

      it("a second run reads the store again and writes nothing", async () => {
        await deployStep(h.session, {});
        await deployStep(h.session, {});
        expect(h.stores.next.applied).toHaveLength(1);
      });

      it("a refused store leaves the deploys on the old server", async () => {
        h.handler.answer = (request) => request.kind !== "host-apply";
        await expect(deployStep(h.session, {})).rejects.toMatchObject({ code: "APPROVAL_REFUSED" });
        expect(h.api.servers).toEqual(["old"]);
        expect(h.stores.next.secrets).toBeUndefined();
        untouched(h);
      });

      it("a write cut off before it was recorded is this computer's own for the next run", async () => {
        const { host } = h.services;
        if (host === undefined) throw new Error("no host adapter");
        h.services.host = {
          ...host,
          apply: async (...args) => {
            await host.apply(...args);
            throw new Error("The connection broke.");
          },
        };
        await expect(deployStep(h.session, {})).rejects.toThrow("broke");
        expect(h.api.servers).toEqual(["old"]);
        h.services.host = host;
        expect(await deployStep(h.session, {})).toBeUndefined();
        expect(h.stores.next.applied).toHaveLength(1);
        untouched(h);
      });

      it("after an abort, provision finds its own store on the old server and changes nothing", async () => {
        const before = await readFile(appValuesFile({ paths: h.paths }), "utf8").catch(() => "");
        await deployStep(h.session, {});
        expect(await abort(h)).toMatchObject({ step: "aborted", done: true });
        untouched(h);
        expect(h.api.who()).toBe("old");
        expect(await keptStoreVersions(h.paths)).toEqual([FIRST_STORE_VERSION]);
        const plan = await readArtifact("plan", h.paths.files.plan);
        expect(
          await requireNewestStore(h.deps, plan, {
            again: "opscrew provision",
            services: { ...h.services, newServer: h.services.remote?.(OLD_IPV4) },
          }),
        ).toBe(true);
        if (before !== "")
          expect(await readFile(appValuesFile({ paths: h.paths }), "utf8")).toBe(before);
      });

      it("a script stops at the store's hash, then at the runner's", async () => {
        Object.assign(h.deps, { interactive: false });
        h.handler.answer = cliAnswer(() => h.cli);
        const first = await deployStep(h.session, {});
        expect(first?.pendingPlanHash).toMatch(/^[0-9a-f]{64}$/);
        expect(h.stores.next.applied).toEqual([]);
        h.session.approve = h.cli.approve = first?.pendingPlanHash ?? "";
        const second = await deployStep(h.session, {});
        expect(h.stores.next.applied).toHaveLength(1);
        expect(h.api.servers).toEqual(["old"]);
        expect(second?.pendingPlanHash).not.toBe(first?.pendingPlanHash);
        h.session.approve = h.cli.approve = second?.pendingPlanHash ?? "";
        expect(await deployStep(h.session, {})).toBeUndefined();
        expect(h.api.who()).toBe("new");
      });
    });
  }

  it("the finish leaves the new server's store alone on this computer's record", async () => {
    const h = await storeMove(["hetzner", "own"], { step: "switched", dns: "none" });
    const fresh = { version: "b".repeat(16), updatedAt: "2026-11-06T12:30:00Z" };
    await keepStoreVersion(h.paths, fresh, { onNewServer: true });
    h.hosts.host(NEW_IPV4).caddy = true;
    const result = await finishRetarget(h.deps, {
      services: h.services,
      confirm: async () => true,
    });
    expect(result).toMatchObject({ step: "finished" });
    expect(await keptStoreVersions(h.paths)).toEqual([fresh.version]);
    noSecretAt(h.github);
  });

  it("says in the finish that the next provision schedules the restore drills at a provider", async () => {
    for (const drills of [true, false]) {
      const h = await storeMove(["own", "hetzner"], { step: "switched", dns: "none" });
      const plan = await readArtifact("plan", h.paths.files.plan);
      const snapshots = {
        schedule: { every: "daily", keep: 2 },
        ...(drills ? { drills: { schedule: "weekly" } } : {}),
      } as DeployPlan["snapshots"];
      await writeArtifact("plan", h.paths.files.plan, { ...plan, snapshots });
      h.hosts.host(NEW_IPV4).caddy = true;
      const { next } = await finishRetarget(h.deps, {
        services: h.services,
        confirm: async () => true,
      });
      expect(next.join("\n").includes("restore drills are not scheduled")).toBe(drills);
    }
  });

  it("refuses to go on once the setting was turned off, or on, during the move", async () => {
    const h = await storeMove(["hetzner", "own"]);
    const plan = await readArtifact("plan", h.paths.files.plan);
    const environment = { ...plan.environment, secrets: undefined } as DeployPlan["environment"];
    await writeArtifact("plan", h.paths.files.plan, { ...plan, environment });
    const all = [
      () => runRetarget(h.deps, { services: h.services }),
      () => abort(h),
      () => finishRetarget(h.deps, { services: h.services }),
    ];
    for (const command of all) {
      const error = await caught(command());
      expect(error.message).toContain("taken out");
      expect(error.hint).toContain("Put it back");
    }
    await writeArtifact("plan", h.paths.files.plan, plan);
    await keepStoreVersion(h.paths, undefined);
    for (const command of all) expect((await caught(command())).message).toContain("was added");
  });

  it("moves from start to finish with no secret at GitHub", async () => {
    const h = await storedApp();
    expect(await h.settle()).toMatchObject({ step: "switched", done: true });
    expect(h.api.servers).toEqual(["old", "nobody", "new"]);
    untouched(h);
    await unsaid(h);
    const finished = await finishRetarget(h.deps, { services: h.services, confirm: h.confirm });
    expect(finished).toMatchObject({ step: "finished", done: true });
    untouched(h);
    expect(await keptStoreVersions(h.paths)).toEqual([h.stores.next.version]);
  });

  it("stops at the start, with nothing changed, when this computer's values may be older or the store is unread", async () => {
    const cases: [(h: Awaited<ReturnType<typeof storedApp>>) => unknown, RegExp][] = [
      [({ stores }) => Object.assign(stores.old, { version: "z".repeat(16) }), /something else/],
      [({ stores }) => Object.assign(stores.old, { used: undefined }), /No deploy has read/],
      [
        ({ stores }) =>
          Object.assign(stores.old, { secrets: { ...OLD_SET, OPSCREW_AGENT_TOKEN: "x" } }),
        /OPSCREW_AGENT_TOKEN/,
      ],
    ];
    for (const [change, why] of cases) {
      const h = await storedApp();
      change(h);
      const before = await readFile(h.paths.files.plan, "utf8");
      const error: OpsCrewError = await caught(run(h));
      expect(error.message).toMatch(why);
      expect(error.message).toContain("Nothing was changed.");
      expect(await readFile(h.paths.files.plan, "utf8")).toBe(before);
      expect(h.handler.requests).toEqual([]);
      expect(await keptStoreVersions(h.paths)).toEqual([FIRST_STORE_VERSION]);
    }
  });

  it("stops at the start when the new server's runner needs the key of an encrypted file and nobody gives it (127)", async () => {
    const environment = {
      ...ON_SERVER,
      encryptedFiles: [{ file: "app.pem", mountPath: "/app/keys/app.pem" }],
    } as DeployPlan["environment"];
    const h = await storedApp({ interactive: false, fields: { environment } });
    await writeFile(join(h.root, "app.pem"), sealGitCrypt(gitCryptKey(), Buffer.from("pem")));
    await h.git(h.root, "add", "app.pem");
    await h.git(h.root, "commit", "-q", "-m", "the app's file");
    const before = await readFile(h.paths.files.plan, "utf8");
    const error: OpsCrewError = await caught(run(h));
    expect(error.message).toContain("needs the git-crypt key that opens app.pem");
    expect(await readFile(h.paths.files.plan, "utf8")).toBe(before);
    expect(h.api.servers).toEqual(["old"]);
  });
});

it("on a computer without the move's version ids, says so beside the changed setting", async () => {
  const h = await storedApp();
  await keepStoreVersion(h.paths, undefined);
  const plan = withServerSecrets(testPlan());
  const error = await caught(requireSameStoreSetting(h.deps, plan, { step: "deployed" }));
  expect(error.message).toContain("was added under environment");
  expect(error.message).toContain("isn't the computer that started it");
  expect(error.hint).toContain("on the computer that started the move");
  expect(error.hint).toContain("`opscrew secrets restore");
});

describe("a move to where no store can be (#774)", () => {
  const plan = withServerSecrets(testPlan());
  const said = (to: Parameters<typeof refuseNoServerThere>[1], lost: boolean) => {
    try {
      refuseNoServerThere(plan, to, " --env prod", lost);
    } catch (error) {
      const { message, hint } = error as OpsCrewError;
      return `${message} ${hint}`;
    }
    return "";
  };
  it("is refused with the way through the Git host", () => {
    expect(said("portainer", false)).toContain(
      "run `opscrew provision --env prod`, merge its pull request",
    );
    expect(said("portainer", false)).toContain("Then set `runner: github` under environment");
    expect(said("aws", false)).toContain("a cloud's managed services");
    expect(said("portainer", true)).toContain("`opscrew secrets restore --env prod`");
  });
  it("says nothing of a server, or of another plan", () => {
    expect(said("own", false)).toBe("");
    expect(said("hetzner", true)).toBe("");
    expect(() => refuseNoServerThere(testPlan(), "portainer", "", false)).not.toThrow();
  });
  it("is refused for the server's runner alone too, which has no server there", () => {
    const { secrets: _secrets, ...environment } = plan.environment ?? {};
    const runs = { ...plan, environment } as typeof plan;
    expect(() => refuseNoServerThere(runs, "portainer", "", false)).toThrow("deploys run on");
    expect(() => refuseNoServerThere(runs, "aws", "", true)).toThrow("the lost server");
    expect(() => refuseNoServerThere(runs, "own", "", false)).not.toThrow();
  });
});
