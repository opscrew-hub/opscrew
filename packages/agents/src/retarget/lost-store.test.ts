// #774: `retarget --server-lost` for an app whose deploys run on its own server (T12212, D15).
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { findExecutable } from "@opscrew/core";
import { AGENT_TOKEN_SECRET, AGENT_URL_VARIABLE, runtimeDir } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { keepStoreVersion, keptStoreVersions } from "../shared/secret-dates";
import { ED25519, FIRST_STORE_VERSION, freshFacts, listedRunner, OLD_IPV4 } from "../testing";
import { crashAfter } from "./__fixtures__/assert";
import { dies } from "./__fixtures__/dies";
import {
  abort,
  broken,
  expectUntouched,
  finish,
  type LostWorld,
  lostWorld,
  planOf,
  SSH,
  snapshot,
} from "./__fixtures__/lost";
import { CloudHost, JobGitHub, LABEL, nameOn, OLD_RUNNER, OwnHost } from "./__fixtures__/runners";
import { noSecretAt, OLD_SET, storedApp, withStores } from "./__fixtures__/stores";
import { isServerLostRequest } from "./lost";
import type { RetargetOptions } from "./types";

const APP_ENV = "OPSCREW_APP_ENV";
type Where = "server" | "github";

/** An app with the server's runner, whose server is gone; its secrets were there or at GitHub. */
async function lostApp(where: Where, next?: string) {
  const w = await lostWorld({
    change: (plan) => ({
      ...plan,
      environment: {
        deploySource: { from: "main" },
        runner: "server",
        ...(where === "server" ? { secrets: "server" } : {}),
      } as DeployPlan["environment"],
    }),
  });
  const address = next ?? w.newServer.ipv4;
  const api = new JobGitHub();
  api.newRunner = nameOn(address);
  api.runners = [listedRunner(1, OLD_RUNNER, LABEL, { status: "offline" })];
  const own = new OwnHost(api, w.paths.projectId);
  Object.assign(w.services, {
    runnerGitHub: api,
    runnerHost: new CloudHost(api),
    own: { ...w.services.own, host: own },
  });
  // Only the new server has a store that answers.
  const stores = withStores(w.services, {}, { old: "203.0.113.250", next: address });
  if (where === "server") {
    await keepStoreVersion(w.paths, {
      version: FIRST_STORE_VERSION,
      updatedAt: "2026-10-01T10:00:00Z",
    });
  }
  w.github.runsOn = () => {
    if (api.who() !== "new") throw new Error("the deploy waits: no runner has its label");
    return address;
  };
  return Object.assign(w, { api, own, store: stores.next });
}
type LostApp = Awaited<ReturnType<typeof lostApp>>;

const firstApproval = (w: LostWorld) => w.handler.requests.find(isServerLostRequest)?.details ?? "";

/** The app runs on the new server, whose runner takes the deploys, with its secrets where they were. */
async function moved(w: LostApp, where: Where, finished = false) {
  expect(w.api.who()).toBe("new");
  if (where === "server") {
    expect(w.store.applied).toHaveLength(1);
    expect(w.store.secrets?.[APP_ENV]).toContain("SESSION_SECRET=");
    noSecretAt(w.github);
    // The lost server's id stays beside it for an abort, until the finish.
    const ids = finished ? [w.store.version] : [w.store.version, FIRST_STORE_VERSION];
    expect(await keptStoreVersions(w.paths)).toEqual(ids);
  } else {
    expect(w.github.secrets.get(APP_ENV)).toContain("SESSION_SECRET=");
    expect(w.store.applied).toEqual([]);
  }
  expect(w.touched).toEqual([]);
}

describe.skipIf(!findExecutable("git"))("a lost server that ran the app's deploys", () => {
  for (const where of ["server", "github"] as const) {
    describe(`with the secrets at: ${where}`, () => {
      it("the lost runner loses the label, and the new server takes the deploys", async () => {
        const w = await lostApp(where);
        expect(await w.settle()).toMatchObject({ step: "switched", done: true });
        await moved(w, where);
        expect(w.api.servers).toEqual(["old", "nobody", "new"]);
        expect(firstApproval(w).includes("are the ones this computer has")).toBe(
          where === "server",
        );
        expect(await finish(w)).toMatchObject({ step: "finished", done: true });
        await moved(w, where, true);
        expect(w.api.runners.map(({ name }) => name)).toEqual([w.api.newRunner]);
      });

      it("works when GitHub no longer lists the lost runner", async () => {
        const w = await lostApp(where);
        w.api.runners = [];
        expect(await w.settle()).toMatchObject({ step: "switched", done: true });
        await moved(w, where);
      });

      it("works when the machine was set up anew at the same address", async () => {
        const w = await lostApp(where, OLD_IPV4);
        w.ports.set(SSH, "open");
        w.keys.at = [{ type: "ssh-ed25519", key: ED25519.replace(/.{8}$/, "AAAAAAAA") }];
        w.old.back = true;
        w.own.facts = freshFacts({
          addresses: [{ interface: "eth0", family: "ipv4", address: OLD_IPV4, public: true }],
        });
        w.hosts.host(OLD_IPV4).db = "empty";
        const start: RetargetOptions = {
          ...w.lose,
          to: "own",
          ownServer: {
            host: OLD_IPV4,
            port: 22,
            user: "root",
            agent: true,
            reachable: true,
            serve: "dns-only",
          },
        };
        expect(await w.settle(start)).toMatchObject({ step: "switched", done: true });
        await moved(w, where);
        // The same name on both sides: the finish keeps the runner that is there.
        await finish(w);
        expect(w.api.runners).toEqual([
          expect.objectContaining({ name: OLD_RUNNER, labels: expect.arrayContaining([LABEL]) }),
        ]);
      });
    });
  }

  it("names a value that is missing here, the agent's token too, before anything changes", async () => {
    const w = await lostApp("server");
    const compose = join(w.root, runtimeDir(w.plan), "compose.yaml");
    await mkdir(dirname(compose), { recursive: true });
    await writeFile(compose, "services:\n  app: {}\n  opscrew-agent: {}\n");
    await w.git(w.root, "add", "-f", compose);
    await w.git(w.root, "commit", "-q", "-m", "the agent");
    const before = await snapshot(w);
    const error = await broken(w, w.lose);
    expect(error).toContain(AGENT_TOKEN_SECRET);
    expect(error).toContain(AGENT_URL_VARIABLE);
    expect(error).toContain("opscrew secrets restore");
    await expectUntouched(w, before);
    expect(w.handler.requests).toEqual([]);
    expect(await keptStoreVersions(w.paths)).toEqual([FIRST_STORE_VERSION]);
  });

  it("an abort leaves the plan and the kept version as they were", async () => {
    const w = await lostApp("server");
    // The abort prices the plan again; nothing else of it changes.
    const plan = async () => {
      const { updatedAt: _at, cost: _cost, ...rest } = await planOf(w);
      return rest;
    };
    const before = await plan();
    w.handler.answer = (request) => request.kind !== "iac-apply";
    await broken(w, w.lose);
    w.handler.answer = () => true;
    expect(await abort(w)).toMatchObject({ step: "aborted", done: true });
    expect(await plan()).toEqual(before);
    expect(await keptStoreVersions(w.paths)).toEqual([FIRST_STORE_VERSION]);
    expect(w.api.servers).toEqual(["old"]);
    expect(w.store.applied).toEqual([]);
  });
});

describe.skipIf(!findExecutable("git"))(
  "a server with the secrets that dies during its move",
  () => {
    it("is finished without it after the switch", async () => {
      const h = await storedApp();
      expect(await h.settle()).toMatchObject({ step: "switched", done: true });
      const old = dies(h);
      expect(await old.finish()).toMatchObject({ step: "finished", done: true });
      expect(old.touched).toEqual([]);
      expect(h.api.who()).toBe("new");
      expect(h.api.runners.map(({ name }) => name)).toEqual([h.api.newRunner]);
      expect(await keptStoreVersions(h.paths)).toEqual([h.stores.next.version]);
      noSecretAt(h.github);
    });

    it("is undone without it before the copy, and the lost server's version stays the kept one", async () => {
      const h = await storedApp();
      crashAfter(h, "deployed");
      await expect(h.settle()).rejects.toThrow("interrupted");
      expect(h.api.who()).toBe("new");
      const old = dies(h);
      expect(await old.abort()).toMatchObject({ step: "aborted", done: true });
      expect(old.touched).toEqual([]);
      expect(h.api.who()).toBe("old");
      expect(h.stores.old.secrets).toEqual(OLD_SET);
      expect(await keptStoreVersions(h.paths)).toEqual([FIRST_STORE_VERSION]);
      noSecretAt(h.github);
    });
  },
);
