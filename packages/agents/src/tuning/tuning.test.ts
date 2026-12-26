// Feature 106 (T10606): the kernel settings of `plan.tuning` on the servers of an app.
import { HOST_TUNING_KEYS, type TuningFacts } from "@opscrew/connector-ssh-host";
import {
  type DeployPlan,
  DeployPlanSchema,
  TUNING_SETTINGS,
  type TuningEntry,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import type { LaterPlan } from "../provision/types";
import { APP_HOST, DATA_HOST, type SplitWorld, splitWorld } from "../status/__fixtures__/split";
import { FakeTunedServers, freshTuning, type ScriptedApprovalHandler } from "../testing";
import {
  tuneCreatedServers,
  tuningAfterMove,
  tuningChecks,
  tuningDrift,
  tuningStatusLines,
  withTuned,
} from "./index";

const SWAPPINESS: TuningEntry = { setting: "vm.swappiness", value: 10 };
const QUEUE: TuningEntry = { setting: "net.core.somaxconn", value: 8192, server: "data" };

const withTuning = (plan: DeployPlan, tuning: TuningEntry[] | undefined): DeployPlan => {
  const { tuning: _before, ...rest } = plan;
  return DeployPlanSchema.parse(tuning === undefined ? rest : { ...rest, tuning });
};

/** The split app's two servers, both OpsCrew's, with their settings. */
async function world(options: Parameters<typeof splitWorld>[0] = {}) {
  const w = await splitWorld(options);
  const servers = new FakeTunedServers({ [APP_HOST]: freshTuning(), [DATA_HOST]: freshTuning() });
  const services = {
    remote: servers.remote,
    serverHost: {
      inspect: async () => {
        throw new Error("a created server's tuning needs no whole inspection");
      },
      apply: servers.apply,
    },
  };
  const run = (plan: DeployPlan, more: { planOnly?: boolean; later?: LaterPlan[] } = {}) =>
    tuneCreatedServers(w.deps, {
      plan,
      services,
      phase: "provision",
      command: "opscrew provision",
      ...more,
    });
  const requests = (w.deps.approvalHandler as ScriptedApprovalHandler).requests;
  return { ...w, servers, services, run, requests };
}

const live = (facts: TuningFacts | undefined, key: string) => facts?.live[key];

describe("the settings both packages know", () => {
  it("are the same for a whole server", () => {
    const planned = Object.entries(TUNING_SETTINGS)
      .filter(([, spec]) => (spec.on as readonly string[]).includes("server"))
      .map(([key]) => key);
    expect([...HOST_TUNING_KEYS].sort()).toEqual(planned.sort());
  });
});

describe("tuning a server OpsCrew created", () => {
  it("reads no server and asks nothing without tuning", async () => {
    const w = await world();
    expect(await w.run(w.plan)).toEqual([]);
    expect(await tuningDrift(w.deps, w.plan, w.services, [])).toEqual([]);
    expect(await tuningChecks(w.deps, w.plan, { ...w.services, flag: "" })).toEqual([]);
    expect(w.deps.audit.entries).toEqual([]);
  });

  it("changes each server only with its own plan's approval, and shows the same plan before", async () => {
    const w = await world();
    const plan = withTuning(w.plan, [SWAPPINESS, QUEUE]);
    const shown = await w.run(plan, { planOnly: true });
    expect(w.servers.applies).toEqual([]);
    expect(w.requests).toEqual([]);

    const outcomes = await w.run(plan);
    expect(outcomes.map(({ hash }) => hash)).toEqual(shown.map(({ hash }) => hash));
    expect(w.requests.map(({ kind, title }) => [kind, title])).toEqual([
      ["host-apply", 'Tune server app for "shop"'],
      ["host-apply", 'Tune server data for "shop"'],
    ]);
    expect(w.requests[0]?.details).toContain("vm.swappiness from 60 to 10");
    expect(live(w.servers.servers[APP_HOST], "vm.swappiness")).toBe("10");
    expect(live(w.servers.servers[DATA_HOST], "net.core.somaxconn")).toBe("8192");
    expect(live(w.servers.servers[DATA_HOST], "vm.swappiness")).toBe("60");

    // Again: nothing to change, nothing asked.
    await w.run(plan);
    expect(w.requests).toHaveLength(2);
    expect(w.servers.applies).toHaveLength(2);
  });

  it("puts the first values back when the plan no longer asks for them", async () => {
    const w = await world();
    const plan = withTuned(withTuning(w.plan, [SWAPPINESS, QUEUE]));
    expect(plan.deployment.tuned).toEqual(["app", "data"]);
    await w.run(plan);
    const less = withTuning(plan, [SWAPPINESS]);
    await w.run(less);
    expect(w.servers.servers[DATA_HOST]).toEqual(freshTuning());
    expect(live(w.servers.servers[APP_HOST], "vm.swappiness")).toBe("10");
    const none = withTuning(plan, undefined);
    await w.run(none);
    expect(w.servers.servers[APP_HOST]).toEqual(freshTuning());
    // The record goes with the last setting, and then no server is read for it any more.
    expect("tuned" in withTuned(none).deployment).toBe(false);
  });

  it("keeps what another app on the server still asks for", async () => {
    const w = await world();
    const plan = withTuned(withTuning(w.plan, [SWAPPINESS]));
    await w.run(plan);
    const facts = w.servers.servers[APP_HOST] as TuningFacts;
    w.servers.servers[APP_HOST] = {
      ...facts,
      apps: [...facts.apps, { app: "blog", settings: { "vm.swappiness": "10" } }],
    };
    await w.run(withTuning(plan, undefined));
    expect(live(w.servers.servers[APP_HOST], "vm.swappiness")).toBe("10");
    expect(w.servers.servers[APP_HOST]?.apps.map(({ app }) => app)).toEqual(["blog"]);
  });

  it("stops before any approval when another app wants a different value", async () => {
    const w = await world();
    w.servers.servers[APP_HOST] = {
      ...freshTuning(),
      apps: [{ app: "blog", settings: { "vm.swappiness": "30" } }],
    };
    await expect(w.run(withTuning(w.plan, [SWAPPINESS]))).rejects.toThrow(/"blog" 30/);
    expect(w.requests).toEqual([]);
    expect(w.servers.applies).toEqual([]);
  });

  it("says that the plan for a server that doesn't exist yet follows", async () => {
    const w = await world();
    const later: LaterPlan[] = [];
    const base = {
      ...w.plan,
      servers: w.plan.servers?.map((server) => ({ ...server, name: "data" })),
    };
    const { updateServerAddresses } = await import("../shared/server-record");
    await updateServerAddresses(w.deps.paths, ({ deployment: _gone, ...rest }) => rest);
    expect(await w.run(withTuning(base, [SWAPPINESS]), { planOnly: true, later })).toEqual([]);
    expect(later).toEqual([
      {
        plan: "the host plan that tunes server app",
        why: expect.stringContaining("The host plan that tunes server app follows"),
      },
    ]);
  });
});

describe("drift and verify", () => {
  async function tuned(over: Parameters<typeof splitWorld>[0] = {}) {
    const w = await world(over);
    const plan = withTuned(withTuning(w.plan, [SWAPPINESS, QUEUE]));
    await w.run(plan);
    const check = async () => ({
      drift: await tuningDrift(w.deps, plan, w.services, []),
      verify: await tuningChecks(w.deps, plan, { ...w.services, flag: " --env staging" }),
    });
    const change = (host: string, key: string, value: string) => {
      const facts = w.servers.servers[host] as TuningFacts;
      w.servers.servers[host] = { ...facts, live: { ...facts.live, [key]: value } };
    };
    return { ...w, plan, check, change };
  }

  it("find nothing on servers as provision left them", async () => {
    const { check } = await tuned();
    const { drift, verify } = await check();
    expect(drift).toEqual([]);
    expect(verify.map(({ id, status }) => [id, status])).toEqual([
      ["server-tuning", "pass"],
      ["server-tuning-data", "pass"],
    ]);
  });

  it("name a setting that went back, which provision sets again", async () => {
    const { check, change } = await tuned();
    change(DATA_HOST, "net.core.somaxconn", "4096");
    const { drift, verify } = await check();
    expect(drift).toEqual([
      {
        area: "sysctl",
        title: "Server data: The server's tuning (tuning in opscrew/plan.yaml)",
        detail: "net.core.somaxconn is 4096, and the plan asks for 8192.",
        restoredByProvision: true,
      },
    ]);
    expect(verify[1]).toMatchObject({
      status: "warn",
      remediation: expect.stringContaining("opscrew provision --env staging"),
    });
  });

  it("name a value the owner set since, which provision leaves", async () => {
    const { check, change } = await tuned();
    change(APP_HOST, "vm.swappiness", "35");
    const { drift, verify } = await check();
    expect(drift).toHaveLength(1);
    expect(drift[0]).toMatchObject({ restoredByProvision: false });
    expect(drift[0]?.detail).toContain("vm.swappiness is 35");
    expect(verify[0]?.remediation).toContain("OpsCrew doesn't change a value of yours");
  });

  it("say which server could not be read, and go on", async () => {
    const { deps, plan, services, servers } = await tuned();
    delete servers.servers[APP_HOST];
    const notes: string[] = [];
    expect(await tuningDrift(deps, plan, services, notes)).toEqual([]);
    expect(notes).toEqual([
      expect.stringContaining("OpsCrew could not check the tuning of server app."),
    ]);
    const checks = await tuningChecks(deps, plan, { ...services, flag: "" });
    expect(checks.map(({ status }) => status)).toEqual(["warn", "pass"]);
  });
});

describe("what is on a server beside OpsCrew's own settings", () => {
  async function tuned(over: Partial<TuningFacts>) {
    const w = await world();
    const plan = withTuned(withTuning(w.plan, [SWAPPINESS]));
    await w.run(plan);
    w.servers.servers[APP_HOST] = { ...(w.servers.servers[APP_HOST] as TuningFacts), ...over };
    return { ...w, plan };
  }

  it("something of a newer version stops provision, and drift, verify and status name it", async () => {
    const { deps, plan, servers, services, run, requests } = await tuned({
      unknown: ["net.core.busy_poll"],
    });
    const before = structuredClone(servers.servers[APP_HOST]);
    const asked = requests.length;
    const more = withTuning(plan, [{ ...SWAPPINESS, value: 20 }]);
    await expect(run(more)).rejects.toThrow(/net\.core\.busy_poll/);
    await expect(run(withTuning(plan, undefined))).rejects.toThrow(/net\.core\.busy_poll/);
    expect(servers.servers[APP_HOST]).toEqual(before);
    expect(requests).toHaveLength(asked);

    const named = expect.stringContaining("net.core.busy_poll");
    expect(await tuningDrift(deps, plan, services, [])).toEqual([
      expect.objectContaining({ detail: named, restoredByProvision: false }),
    ]);
    const [check] = await tuningChecks(deps, plan, { ...services, flag: "" });
    expect(check).toMatchObject({
      status: "warn",
      message: named,
      remediation: "Update OpsCrew, then run the command again.",
    });
    expect((await tuningStatusLines(deps, plan, services)).at(-1)).toMatch(
      /^Server app: .*net\.core\.busy_poll.*Update OpsCrew/,
    );
  });

  it("verify names a file of the owner's that OpsCrew's overrules, and one that overrules it", async () => {
    const mine = { key: "vm.swappiness", value: "30", when: "earlier" as const };
    const file = "/etc/sysctl.d/10-mine.conf";
    const w = await tuned({ others: [{ ...mine, file }] });
    const verify = async () => (await tuningChecks(w.deps, w.plan, { ...w.services, flag: "" }))[0];
    expect(await verify()).toMatchObject({
      status: "pass",
      message: expect.stringContaining(file),
    });
    const facts = w.servers.servers[APP_HOST] as TuningFacts;
    const last = "/etc/sysctl.d/99-mine.conf";
    w.servers.servers[APP_HOST] = { ...facts, others: [{ ...mine, when: "later", file: last }] };
    expect(await verify()).toMatchObject({
      status: "warn",
      message: expect.stringContaining(`${last} sets vm.swappiness to 30`),
      remediation: expect.stringContaining("Take the line out of that file"),
    });
  });

  it("the image a login becomes root in goes again when a look brought it", async () => {
    const { deps, plan, servers, services, run } = await tuned({});
    servers.imageMissing = true;
    await tuningDrift(deps, plan, services, []);
    expect(servers.imagesDropped).toBe(1);
    await tuningChecks(deps, plan, { ...services, flag: "" });
    expect(servers.imagesDropped).toBe(2);
    await tuningStatusLines(deps, plan, services);
    expect(servers.imagesDropped).toBe(3);
    await run(plan, { planOnly: true });
    expect(servers.imagesDropped).toBe(4);
  });
});

describe("the plan around it", () => {
  const planOf = async (tuning: TuningEntry[]) => {
    const { plan }: SplitWorld = await splitWorld();
    return withTuning(plan, tuning);
  };
  const container: TuningEntry = { ...SWAPPINESS, setting: "open-files", value: 4096 };

  it("status names each setting and its place", async () => {
    const { deps } = await world();
    const plan = await planOf([SWAPPINESS, { ...container, service: "app" }]);
    expect(await tuningStatusLines(deps, plan, null)).toEqual([
      "Tuning: vm.swappiness on server app: 10; open-files of app: 4096. `opscrew drift` compares it with the server.",
    ]);
    const { tuning: _none, ...untuned } = plan;
    expect(await tuningStatusLines(deps, untuned as DeployPlan, null)).toEqual([]);
  });

  it("a move leaves the old server's own settings there, and takes the containers' with it", async () => {
    const app = { ...container, service: "app" };
    const plan = await planOf([SWAPPINESS, QUEUE, app]);
    expect(tuningAfterMove(plan, plan.target)).toEqual({
      kept: [QUEUE, app],
      dropped: [SWAPPINESS],
    });
    const portainer = { provider: "portainer" } as unknown as DeployPlan["target"];
    expect(tuningAfterMove(plan, portainer)).toEqual({ dropped: [SWAPPINESS, QUEUE, app] });
  });
});
