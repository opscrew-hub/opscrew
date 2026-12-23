/**
 * `opscrew retarget` while the deploys are paused for a database's promotion (057, 100, T10022):
 * the app's own server held the primary, its standby on `data` took over, and the app has to move.
 * The move ends that pause itself, right before its first deploy, only once the deploys' branch
 * holds the promoted plan and the files the new side deploys; otherwise it stops before it creates
 * or stores anything.
 */
import { findExecutable } from "@opscrew/core";
import { DEPLOY_PAUSED_VARIABLE } from "@opscrew/iac-templates";
import {
  type DeployPlan,
  DeployPlanSchema,
  readArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { stringify } from "yaml";
import { networked } from "../network/__fixtures__/plans";
import { updateServerAddresses } from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { moveHarness, OLD_IPV4 } from "../testing";
import { caught, crashAfter } from "./__fixtures__/assert";
import { cloudFacts, cloudHosts } from "./network.fakes";
import { runRetarget } from "./run";
import type { RetargetServices } from "./types";

const DATA_IP = "203.0.113.20";
const SINCE = "2026-10-13T11:00:00.000Z";
const FENCED = "2026-10-13T11:00:05.000Z";
const PLAN = "opscrew/plan.yaml";

type World = Awaited<ReturnType<typeof promotedWorld>>;

/**
 * The move's app on its Hetzner server whose `db` was promoted from there to `data`, as
 * `opscrew db promote` leaves it: the plan names the old primary as stopped, and the deploys are
 * paused. GitHub's `main` holds what the bare remote does; `main.plan` stands in for its plan.
 */
async function promotedWorld() {
  const h = await moveHarness();
  const { network: _none, ...base } = h.plan;
  const on = (server?: string): Omit<DeployPlan, "network"> => ({
    ...base,
    servers: [
      {
        name: "data",
        target: {
          provider: "hetzner",
          mode: "vps-compose",
          location: "nbg1",
          serverType: "cx23",
          backups: true,
        },
      },
    ],
    services: base.services.map((s) =>
      s.name === "db"
        ? {
            ...s,
            ...(server === undefined ? {} : { server }),
            replica: { server: server === undefined ? "data" : "app" },
          }
        : s,
    ),
    deployment: {
      ...base.deployment,
      placement: { ...base.deployment.placement, db: server ?? "app" },
      replicas: {
        db:
          server === undefined
            ? { server: "data", major: 17 }
            : { server: "app", major: 17, fencedAt: FENCED },
      },
    },
  });
  const { plan, privateKeys } = networked(on("data"));
  const before = DeployPlanSchema.parse({ ...on(), network: plan.network });
  await writeArtifact("plan", h.paths.files.plan, plan);
  await recordGeneratedEntries(h.deps, "network", privateKeys);
  await updateServerAddresses(h.paths, (current) => ({
    ...current,
    servers: { data: { ipv4: DATA_IP } },
  }));
  h.github.variables.set(
    DEPLOY_PAUSED_VARIABLE,
    JSON.stringify({ "shop/prod": { reason: "promote", since: SINCE, db: "db" } }),
  );
  const main: { plan?: string } = {};
  Object.assign(h.github, {
    fileText: async (_owner: string, _repo: string, path: string, ref: string) =>
      path === PLAN && main.plan !== undefined
        ? main.plan
        : h.git(h.bare, "show", `${ref}:${path}`).catch(() => undefined),
  });
  /** Commits what is on this computer, and merges its branch into `main` on GitHub. */
  const merge = async () => {
    await h.git(h.root, "add", "opscrew");
    if ((await h.git(h.root, "status", "--porcelain", "--untracked-files=no")) !== "") {
      await h.git(h.root, "commit", "-q", "-m", "the promoted plan");
    }
    await h.git(h.root, "push", "-q", h.bare, "HEAD:refs/heads/main");
  };
  const member = (name: string) => plan.network?.members.find((m) => m.name === name);
  const net = cloudHosts({
    [OLD_IPV4]: cloudFacts({ publicKey: member("app")?.publicKey }),
    [DATA_IP]: cloudFacts({ publicKey: member("data")?.publicKey }),
  });
  const services: RetargetServices = { ...h.services, serverHost: net.adapter };
  /** Each secret stored and each deploy started: whether the deploys were paused then. */
  const order: string[] = [];
  const paused = () => (h.github.variables.has(DEPLOY_PAUSED_VARIABLE) ? "paused" : "resumed");
  const store = h.github.setActionsSecret.bind(h.github);
  h.github.setActionsSecret = async (...args) => {
    order.push(`secret, ${paused()}`);
    return store(...args);
  };
  const dispatch = h.github.dispatchWorkflow.bind(h.github);
  h.github.dispatchWorkflow = async (...args) => {
    order.push(`deploy, ${paused()}`);
    return dispatch(...args);
  };
  return {
    ...h,
    plan,
    before,
    main,
    merge,
    order,
    dataAddress: member("data")?.address ?? "",
    move: () => runRetarget(h.deps, { services }),
  };
}

const pauseOf = (w: World) =>
  (JSON.parse(w.github.variables.get(DEPLOY_PAUSED_VARIABLE) ?? "{}") as Record<string, unknown>)[
    "shop/prod"
  ];

/** Nothing was stored or deployed, and the promotion's pause is as it was. */
function expectNothingStored(w: World): void {
  expect(w.github.secrets.size).toBe(0);
  expect(w.order).toEqual([]);
  expect(pauseOf(w)).toEqual({ reason: "promote", since: SINCE, db: "db" });
}

describe.skipIf(!findExecutable("git"))("a move with the deploys paused for a promotion", () => {
  it("stores the secrets, ends the pause, then deploys, once the branch holds the new side's files", async () => {
    const w = await promotedWorld();
    await w.merge();

    // The plan is on main, the files the new side deploys are not: a pull request first.
    const stop = await w.move();
    expect(stop).toMatchObject({ step: "created", done: false });
    const next = stop.next.join(" ");
    expect(next).toContain("https://github.com/acme/shop/pull/7");
    expect(next).toContain("stay paused");
    expect(next).not.toContain("every push deploys");
    expect(w.engine.state.servers.server).toBeDefined();
    expectNothingStored(w);

    await w.merge();
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    const first = w.order.findIndex((each) => each.startsWith("deploy"));
    expect(first).toBeGreaterThan(0);
    expect(new Set(w.order.slice(0, first))).toEqual(new Set(["secret, paused"]));
    expect(w.order[first]).toBe("deploy, resumed");
    expect(w.github.secrets.get("OPSCREW_HOST")).toBe(w.newServer.ipv4);
    expect(w.github.secrets.get("OPSCREW_APP_ENV")).toContain(`@${w.dataAddress}:5432`);
    expect(w.reporter.text()).toContain("The deploys of shop/prod resume");
    // The window's own pause is gone too.
    expect(pauseOf(w)).toBeUndefined();
    const actions = w.audit.entries.map((entry) => entry.action);
    expect(actions.indexOf("resume the deploys of shop/prod")).toBeLessThan(
      actions.indexOf("dispatch workflow"),
    );
  });

  it.each([
    {
      why: "the branch doesn't hold the promoted plan",
      spoil: async (w: World) => {
        w.main.plan = stringify(w.before);
      },
      says: "main does not hold",
    },
    {
      why: "the branch has the database on another server",
      spoil: async (w: World) => {
        w.main.plan = stringify({
          ...w.plan,
          services: w.plan.services.map((s) => {
            const { server: _data, ...rest } = s;
            return s.name === "db" ? rest : s;
          }),
        });
      },
      says: "main doesn't have db on the same server",
    },
    {
      why: "this computer's plan doesn't record the promotion",
      spoil: async (w: World) => {
        const { replicas: _none, ...deployment } = w.plan.deployment;
        await writeArtifact("plan", w.paths.files.plan, {
          ...w.plan,
          services: w.plan.services.map((s) => {
            const { replica: _gone, ...rest } = s;
            return rest;
          }),
          deployment,
        });
      },
      says: "does not record it",
    },
  ])("is refused before any change when $why", async ({ spoil, says }) => {
    const w = await promotedWorld();
    await w.merge();
    await spoil(w);
    const error = await caught(w.move());
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(says);
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("opscrew retarget");
    expect(w.events.filter((e) => ["approval", "apply"].includes(e.type))).toEqual([]);
    expect((await readArtifact("plan", w.paths.files.plan)).retarget).toBeUndefined();
    expectNothingStored(w);
  });

  it("looks at the branch again before it creates the server and before it stores the secrets", async () => {
    const w = await promotedWorld();
    await w.merge();
    crashAfter(w, "renamed");
    await expect(w.move()).rejects.toThrow("interrupted");
    w.main.plan = stringify(w.before);
    expect((await caught(w.move())).message).toContain("Nothing was created on the new side.");
    expect(w.engine.state.servers.server).toBeUndefined();

    delete w.main.plan;
    crashAfter(w, "created");
    await expect(w.move()).rejects.toThrow("interrupted");
    w.main.plan = stringify(w.before);
    expect((await caught(w.move())).message).toContain("No GitHub secret was changed");
    expectNothingStored(w);

    delete w.main.plan;
    await w.move();
    await w.merge();
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
  });

  it("goes on when run again after GitHub refused to end the pause, with the secrets stored again", async () => {
    const w = await promotedWorld();
    await w.merge();
    await w.move();
    await w.merge();
    const remove = w.github.deleteRepoVariable.bind(w.github);
    w.github.deleteRepoVariable = async () => {
      w.github.deleteRepoVariable = remove;
      throw new Error("GitHub (HTTP 502)");
    };
    await expect(w.move()).rejects.toThrow("502");
    expect(pauseOf(w)).toMatchObject({ reason: "promote" });
    expect(w.github.runs).toEqual([]);
    const stored = w.order.length;
    expect(stored).toBeGreaterThan(0);

    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(w.order.slice(stored, 2 * stored)).toEqual(w.order.slice(0, stored));
    expect(w.order[2 * stored]).toBe("deploy, resumed");
  });
});
