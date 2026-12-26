import { rm } from "node:fs/promises";
import { type HostFacts, HostFactsSchema } from "@opscrew/connector-ssh-host";
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import { type DeployPlan, readArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import {
  createdServerFacts,
  freshFacts,
  SERVER_IPV4,
  secondAppRecord,
  sharedServerProject,
  testPlan,
} from "../testing";
import { appWords, otherAppsMemory, otherAppsOnServer, requireNoOtherApps } from "./guard";

/**
 * The first app's deps and plan (its repository, provisioned on a server OpsCrew created), with a
 * server whose inspection reports `facts` (or throws `fails`); the hosts reached and the inspections'
 * options are kept.
 */
async function firstAppOnServer(o: { facts?: HostFacts; fails?: Error } = {}) {
  const project = await sharedServerProject();
  const deps = { ...project.deps, paths: project.first };
  const plan = await readArtifact("plan", project.first.files.plan);
  const hosts: string[] = [];
  const inspections: { rootImage?: string }[] = [];
  const services = {
    remote: (host: string): RemoteExec => {
      hosts.push(host);
      return {
        host,
        run: async () => {
          throw new Error("the fake inspection should have handled this");
        },
      };
    },
    inspect: async (_remote: RemoteExec, options: { rootImage?: string }) => {
      inspections.push(options);
      if (o.fails !== undefined) throw o.fails;
      return o.facts ?? createdServerFacts();
    },
  };
  /** Everything the fakes saw: nothing of the address or the deploy key leaves. */
  const said = (...more: unknown[]) =>
    [deps.reporter.text(), JSON.stringify(deps.audit.entries), ...more.map(String)].join("\n");
  return { project, deps, plan, services, hosts, inspections, said };
}

/** What `requireNoOtherApps` threw, or `undefined`. */
async function refusal(promise: Promise<unknown>) {
  return promise.then(
    () => undefined,
    (error: unknown) => error as { code: string; message: string; hint?: string },
  );
}

describe("otherAppsOnServer", () => {
  it("reads the other apps' records, active and with their data kept, as root through Docker", async () => {
    const records = [secondAppRecord(), secondAppRecord({ app: "archive", state: "data-kept" })];
    const t = await firstAppOnServer({ facts: createdServerFacts(records) });
    const found = await otherAppsOnServer(t.deps, t.plan, { services: t.services });
    expect(found).toEqual({ reached: true, apps: records, unreadable: [] });
    expect(t.hosts).toEqual([SERVER_IPV4]);
    expect(t.inspections).toEqual([{ rootImage: IMAGES.caddy.ref }]);
    expect(t.deps.audit.entries.at(-1)).toMatchObject({
      kind: "remote-exec",
      action: "inspect host (read-only)",
      target: "server",
    });
    expect(t.said()).not.toContain(SERVER_IPV4);
    expect(t.said()).not.toContain(t.project.firstKey);
  });

  it("finds none without a deployment, without connecting", async () => {
    const t = await firstAppOnServer();
    const plan: DeployPlan = testPlan({ domain: "shop.example.com" });
    expect(await otherAppsOnServer(t.deps, plan, { services: t.services })).toEqual({
      reached: true,
      apps: [],
      unreadable: [],
    });
    expect(t.hosts).toEqual([]);
  });

  it("did not reach the server when SSH fails, its login can't read the records, or no login is here", async () => {
    const down = await firstAppOnServer({
      fails: new Error(`ssh: connect to host ${SERVER_IPV4}`),
    });
    const unreached = await otherAppsOnServer(down.deps, down.plan, { services: down.services });
    expect(unreached).toEqual({ reached: false, reason: "it could not be reached over SSH" });
    expect(down.said()).not.toContain(SERVER_IPV4);

    const partial = await firstAppOnServer({
      facts: freshFacts({ user: "deploy", privilege: "none" }),
    });
    expect(
      await otherAppsOnServer(partial.deps, partial.plan, { services: partial.services }),
    ).toEqual({
      reached: false,
      reason: "its deploy login could not read the apps' records there",
    });

    const away = await firstAppOnServer();
    await rm(away.project.first.files.deployKey);
    expect(await otherAppsOnServer(away.deps, away.plan, { services: away.services })).toEqual({
      reached: false,
      reason: "this computer has no deploy login to it",
    });
    expect(away.hosts).toEqual([]);
    const refused = await requireNoOtherApps(
      away.deps,
      away.plan,
      "destroying the server",
      "opscrew destroy",
      { services: away.services },
    ).then(
      () => undefined,
      (error: unknown) => error as { hint?: string },
    );
    expect(refused?.hint).toMatch(
      /^Run `opscrew destroy` on the computer that provisioned the app/,
    );
    expect(refused?.hint).not.toMatch(/reaches it over SSH/);
  });

  it("gives the inspection's own words when it failed on a server it reached", async () => {
    const t = await firstAppOnServer({
      fails: new OpsCrewError(
        "COMMAND_FAILED",
        `OpsCrew could not read the private network's state on the server at ${SERVER_IPV4}.`,
      ),
    });
    expect(await otherAppsOnServer(t.deps, t.plan, { services: t.services })).toEqual({
      reached: false,
      reason: "OpsCrew could not read the private network's state on the server at the server",
    });
  });

  it("lists the records it can't read apart, by name", async () => {
    const t = await firstAppOnServer({ facts: unreadableFacts() });
    expect(await otherAppsOnServer(t.deps, t.plan, { services: t.services })).toEqual({
      reached: true,
      apps: [secondAppRecord({ app: "archive", state: "data-kept" })],
      unreadable: ["inventory"],
    });
  });
});

/** A created server with a record OpsCrew can't read (`inventory`) and one with its data kept. */
function unreadableFacts(): HostFacts {
  return HostFactsSchema.parse({
    ...createdServerFacts([secondAppRecord({ app: "archive", state: "data-kept" })]),
    apps: [
      { name: "archive", record: secondAppRecord({ app: "archive", state: "data-kept" }) },
      { name: "inventory", record: null },
    ],
  });
}

describe("requireNoOtherApps and a record it can't read", () => {
  for (const skip of [false, true]) {
    it(`refuses it as an app that runs there${skip ? ", also with --skip-other-apps-check" : ""}`, async () => {
      const t = await firstAppOnServer({ facts: unreadableFacts() });
      const error = await refusal(
        requireNoOtherApps(t.deps, t.plan, "destroying the server", "opscrew destroy", {
          skip,
          services: t.services,
        }),
      );
      expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
      expect(error?.message).toContain(
        'The server also runs "inventory", whose record on the server OpsCrew can\'t read',
      );
      expect(error?.message).toMatch(/Nothing was changed\.$/);
      expect(error?.hint).toContain("Provision it again with a current OpsCrew in its repository");
      expect(error?.hint).toContain("`opscrew destroy` there first");
    });
  }
});

describe("requireNoOtherApps", () => {
  const again = "opscrew destroy";

  it("refuses while another app runs on the server, naming it and its repository", async () => {
    const t = await firstAppOnServer({ facts: createdServerFacts([secondAppRecord()]) });
    const error = await refusal(
      requireNoOtherApps(t.deps, t.plan, "destroying the server", again, { services: t.services }),
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        'The server also runs "inventory" (from github.com/example/inventory), and destroying the server would break it. Nothing was changed.',
    });
    expect(error?.hint).toBe(
      "Run `opscrew destroy` in its repository first, or `opscrew retarget` there to move it to a server of its own; then run `opscrew destroy` again.",
    );
    expect(t.said(error?.message, error?.hint)).not.toContain(SERVER_IPV4);
  });

  it("refuses while another app's data is kept there, saying how to delete it or to lose it", async () => {
    const t = await firstAppOnServer({
      facts: createdServerFacts([secondAppRecord({ state: "data-kept" })]),
    });
    const error = await refusal(
      requireNoOtherApps(t.deps, t.plan, "destroying the server", again, { services: t.services }),
    );
    expect(error?.message).toContain(
      'The server also keeps the data of "inventory" (from github.com/example/inventory)',
    );
    expect(error?.hint).toContain(
      '`opscrew destroy --delete-data` in the repository of "inventory"',
    );
    expect(error?.hint).toContain("`opscrew destroy --skip-other-apps-check`");
  });

  it("goes on when the server holds no other app", async () => {
    const t = await firstAppOnServer();
    await requireNoOtherApps(t.deps, t.plan, "destroying the server", again, {
      services: t.services,
    });
    expect(t.inspections).toHaveLength(1);
  });

  it("refuses when the server can't be looked at", async () => {
    const t = await firstAppOnServer({ fails: new Error("unreachable") });
    const error = await refusal(
      requireNoOtherApps(t.deps, t.plan, "destroying the server", again, { services: t.services }),
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "OpsCrew couldn't look at the server for other apps (it could not be reached over SSH), and destroying the server would break any that run there. Nothing was changed.",
    });
    expect(error?.hint).toContain("`opscrew destroy --skip-other-apps-check`");
  });
});

describe("requireNoOtherApps of a move, which has no --skip-other-apps-check", () => {
  const ask = (t: Awaited<ReturnType<typeof firstAppOnServer>>, unseen = false) =>
    requireNoOtherApps(t.deps, t.plan, "destroying the server", "opscrew retarget --abort", {
      noSkip: true,
      ...(unseen ? { unseen } : {}),
      services: t.services,
    });

  it("never offers the flag", async () => {
    const kept = await firstAppOnServer({
      facts: createdServerFacts([secondAppRecord({ state: "data-kept" })]),
    });
    const silent = await firstAppOnServer({ fails: new Error("unreachable") });
    for (const t of [kept, silent]) {
      const error = await refusal(ask(t));
      expect(error?.hint).toContain("`opscrew retarget --abort` again");
      expect(error?.hint).not.toContain("--skip-other-apps-check");
    }
  });

  it("goes on past a server that can't be looked at when told to, and past nothing it finds", async () => {
    const silent = await firstAppOnServer({ fails: new Error("unreachable") });
    expect(await ask(silent, true)).toBe(false);
    const empty = await firstAppOnServer();
    expect(await ask(empty, true)).toBe(true);
    for (const state of ["active", "data-kept"] as const) {
      const t = await firstAppOnServer({ facts: createdServerFacts([secondAppRecord({ state })]) });
      expect((await refusal(ask(t, true)))?.code).toBe("PHASE_PRECONDITION");
    }
  });
});

describe("requireNoOtherApps with --skip-other-apps-check", () => {
  const again = "opscrew destroy";
  const skip = (t: Awaited<ReturnType<typeof firstAppOnServer>>) =>
    requireNoOtherApps(t.deps, t.plan, "destroying the server", again, {
      skip: true,
      services: t.services,
    });

  it("still refuses an app that runs there, saying the flag doesn't cover it", async () => {
    const t = await firstAppOnServer({
      facts: createdServerFacts([
        secondAppRecord(),
        secondAppRecord({ app: "archive", state: "data-kept" }),
      ]),
    });
    const error = await refusal(skip(t));
    expect(error).toMatchObject({ code: "PHASE_PRECONDITION" });
    expect(error?.message).toContain(
      'The server also runs "inventory" (from github.com/example/inventory)',
    );
    expect(error?.message).toContain(
      "--skip-other-apps-check doesn't cover an app that runs there",
    );
    expect(error?.message).toMatch(/Nothing was changed\.$/);
    expect(error?.hint).toContain(
      "`opscrew destroy` in its repository first, or `opscrew retarget`",
    );
    expect(error?.hint).not.toContain("To lose that data instead");
    expect(t.inspections).toHaveLength(1);
  });

  it("warns that the data kept there will be lost, then goes on", async () => {
    const t = await firstAppOnServer({
      facts: createdServerFacts([secondAppRecord({ state: "data-kept" })]),
    });
    await skip(t);
    expect(t.deps.reporter.text()).toContain(
      'The data "inventory" (from github.com/example/inventory) kept on the server will be lost',
    );
  });

  it("warns that OpsCrew couldn't look, then goes on, when the server can't be reached", async () => {
    const t = await firstAppOnServer({ fails: new Error("unreachable") });
    await skip(t);
    expect(t.inspections).toHaveLength(1);
    expect(t.deps.reporter.text()).toContain(
      "OpsCrew couldn't look at the server for other apps (it could not be reached over SSH)",
    );

    const partial = await firstAppOnServer({
      facts: freshFacts({ user: "deploy", privilege: "none" }),
    });
    await skip(partial);
    expect(partial.deps.reporter.text()).toContain("going on as you asked");
  });

  it("goes on silently when the server holds no other app", async () => {
    const t = await firstAppOnServer();
    const before = t.deps.reporter.text();
    await skip(t);
    expect(t.inspections).toHaveLength(1);
    expect(t.deps.reporter.text().replace(before, "")).not.toContain("skip-other-apps-check");
    expect(t.said()).not.toContain(SERVER_IPV4);
  });
});

describe("otherAppsMemory", () => {
  it("gives the memory limits of the active records", () => {
    const facts = createdServerFacts([
      secondAppRecord({ memoryMb: 768 }),
      secondAppRecord({ app: "archive", state: "data-kept" }),
    ]);
    expect(otherAppsMemory(facts)).toEqual([{ name: "inventory", memoryMb: 768, tunnel: false }]);
  });
});

describe("appWords", () => {
  it("names an app with its repository, when the record has one", () => {
    expect(appWords(secondAppRecord())).toBe('"inventory" (from github.com/example/inventory)');
    expect(appWords({ app: "archive" })).toBe('"archive"');
  });
});
