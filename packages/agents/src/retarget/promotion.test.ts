/**
 * `opscrew retarget` while the deploys are paused for a database's promotion (057, 100, T10022):
 * the app's own server held the primary, its standby on `data` took over, and the app has to move.
 * The move ends that pause itself, right before its first deploy, only once the deploys' branch
 * holds the promoted plan and the files the new side deploys; otherwise it stops before it creates
 * or stores anything.
 */
import type { FakeFile } from "@opscrew/connector-docker/testing";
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
import { selfHostedServices } from "../design/sizing";
import { networked } from "../network/__fixtures__/plans";
import { updateServerAddresses } from "../shared";
import { recordGeneratedEntries } from "../shared/app-secrets";
import { moveHarness, OLD_IPV4 } from "../testing";
import { caught, crashAfter } from "./__fixtures__/assert";
import { cloudFacts, cloudHosts } from "./network.fakes";
import { runRetarget } from "./run";
import { openSession } from "./session";
import { cloudSide } from "./sides/cloud";
import { FINISH_COMMAND } from "./texts";
import type { RetargetOptions, RetargetServices, RetargetSummary } from "./types";

const DATA_IP = "203.0.113.20";
const SINCE = "2026-10-13T11:00:00.000Z";
const FENCED = "2026-10-13T11:00:05.000Z";
const PLAN = "opscrew/plan.yaml";

type World = Awaited<ReturnType<typeof promotedWorld>>;

/** What the app stored on its server besides the database: files of its own, or a cache's. */
type OtherData = "uploads" | "cache";
const UPLOADS = "/srv/data/shop/uploads";
/** The old primary's folder, which only the app's old server has. */
const OLD_PRIMARY = "/srv/data/shop/db";

const file = (text: string): FakeFile => ({
  type: "file",
  mode: 0o600,
  uid: 999,
  gid: 999,
  data: Buffer.from(text),
});

/**
 * The move's app on its Hetzner server whose `db` was promoted from there to `data`, as
 * `opscrew db promote` leaves it: the plan names the old primary as stopped, and the deploys are
 * paused. GitHub's `main` holds what the bare remote does; `main.plan` stands in for its plan. The
 * old primary's stopped container and its folder are only on the old server, whose compose file is
 * still the one from before the promotion (its app depends on `db`); `other` is what else the app
 * stores there.
 */
async function promotedWorld(other?: OtherData) {
  const h = await moveHarness();
  const { network: _none, ...live } = h.plan;
  const base = {
    ...live,
    services: [
      ...live.services,
      ...(other === "cache"
        ? selfHostedServices({ postgres: false, redis: true }).filter((s) => s.name === "cache")
        : []),
    ],
    ...(other === "uploads" ? { storage: { ...live.storage, files: { dir: "uploads" } } } : {}),
  };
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
  const { hosts } = h;
  const old = hosts.docker(OLD_IPV4);
  const primary = () => [...old.containers.values()].find((c) => c.name === "shop-db-1");
  Object.assign(primary() ?? {}, { state: "exited" });
  hosts.needs.set(OLD_IPV4, ["db"]);
  hosts.services = other === "cache" ? ["cache"] : [];
  if (other === "uploads") {
    const seed = hosts.seed.bind(hosts);
    hosts.seed = (ip, ...rest) => {
      seed(ip, ...rest);
      const docker = hosts.docker(ip);
      if (!docker.folders.has(UPLOADS)) {
        docker.addFolder(UPLOADS, ip === OLD_IPV4 ? { "one.png": file("an avatar") } : {});
      }
      for (const container of docker.containers.values()) {
        if (container.name !== "shop-app-1" || container.mounts.length > 0) continue;
        container.mounts.push({ type: "bind", source: UPLOADS, target: "/app/uploads" });
      }
    };
  }
  hosts.seed(OLD_IPV4, { "one.aof": file("cached pages") });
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
    primary,
    move: (options: RetargetOptions = {}) => runRetarget(h.deps, { services, ...options }),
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

  it.each([
    { other: "uploads", owner: "app", folder: UPLOADS, path: "one.png", holds: "an avatar" },
    {
      other: "cache",
      owner: "cache",
      folder: "/srv/data/shop/cache",
      path: "one.aof",
      holds: "cached pages",
    },
  ] as const)(
    "moves the app's other data ($other) and leaves the old primary's folder behind, as it said",
    async ({ other, owner, folder, path, holds }) => {
      const w = await promotedWorld(other);
      await w.merge();
      let summary: RetargetSummary | undefined;
      await w.move({
        confirmStart: async (shown) => {
          summary = shown;
          return true;
        },
      });
      // Said before the first change: what is copied, and that the old primary's folder is not.
      expect(summary?.data.map((mount) => mount.owner)).toEqual([owner]);
      const said = (summary?.warnings ?? []).join("\n");
      expect(said).toContain(OLD_PRIMARY);
      expect(said).toContain("is not copied");
      expect(said).toContain("`opscrew retarget --finish` deletes");
      expect(w.reporter.text()).toContain(said);

      await w.merge();
      expect(await w.move()).toMatchObject({ step: "switched", done: true });
      const fresh = w.hosts.docker(w.newServer.ipv4);
      expect(fresh.folders.get(folder)?.files.get(path)?.data?.toString("utf8")).toBe(holds);
      expect(fresh.folders.has(OLD_PRIMARY)).toBe(false);
      expect(w.primary()?.state).toBe("exited");
      expect(w.hosts.docker(OLD_IPV4).folders.has(OLD_PRIMARY)).toBe(true);
    },
  );

  it("never starts the old primary when the old side's app starts again", async () => {
    const w = await promotedWorld("cache");
    await w.merge();
    await w.move();
    await w.merge();
    const failed = { exitCode: 1, stdout: "", stderr: "no space left on device" };
    const inWindow = () => w.audit.entries.some((entry) => entry.action === "maintenance window");
    let alsoOld = true;
    w.hosts.fail = (ip, op) =>
      op === "start app" && inWindow() && (ip === w.newServer.ipv4 || alsoOld) ? failed : undefined;
    // By hand, a plain `docker compose up -d` would start it.
    const offline = await caught(w.move());
    expect(offline.message).toContain("could not start the app on the old server");
    expect(offline.hint).toContain("docker compose up -d --no-deps cache app");
    expect(offline.hint).toContain("the old primary of db");

    alsoOld = false;
    await caught(w.move());
    expect(w.hosts.host(OLD_IPV4).app).toBe(true);
    expect(w.primary()?.state).toBe("exited");
    const cache = [...w.hosts.docker(OLD_IPV4).containers.values()].find(
      (container) => container.name === "shop-cache-1",
    );
    expect(cache?.state).toBe("running");

    w.hosts.fail = undefined;
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(w.primary()?.state).toBe("exited");
  });

  it("takes --empty for the app's other data, and says that the old primary isn't moved", async () => {
    const w = await promotedWorld("uploads");
    await w.merge();
    const refused = await caught(w.move({ empty: ["db"] }));
    expect(refused.message).toContain("Nothing was changed.");
    expect(refused.hint).toContain("db runs on the server data since its promotion");
    expect(refused.hint).toContain("the move doesn't copy");
    let summary: RetargetSummary | undefined;
    await caught(
      w.move({
        empty: ["app"],
        confirmStart: async (shown) => {
          summary = shown;
          return false;
        },
      }),
    );
    expect(summary?.data).toMatchObject([{ owner: "app", key: "/app/uploads", copy: false }]);
    expect(summary?.warnings?.join(" ")).toContain(OLD_PRIMARY);
    expectNothingStored(w);
  });

  /** What `opscrew retarget --finish` warns about before the old server's typed name. */
  async function finishWarning(w: World): Promise<string> {
    const session = await openSession(w.deps, await readArtifact("plan", w.paths.files.plan), {
      command: FINISH_COMMAND,
      providers: [w.from, w.to],
      services: w.services,
      oldServerOptional: true,
    });
    let warned = "";
    const stop = await caught(
      cloudSide("old").remove(session, async (preview) => {
        warned = preview.dataWarning ?? "";
        return false;
      }),
    );
    expect(stop.message).toContain("nothing was deleted");
    return warned;
  }

  it("--finish says that the old primary's data goes with the old cloud server, never copied", async () => {
    const w = await promotedWorld();
    await w.merge();
    expect(await w.move()).toMatchObject({ step: "created", done: false });
    await w.merge();
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    const warned = await finishWarning(w);
    expect(warned).toContain(
      `The move copied the app's data to the new side, except ${OLD_PRIMARY}`,
    );
    expect(warned).toContain("db runs on the server data since its promotion");
  });

  it("says nothing of an old primary the server being left never had, as in a second move", async () => {
    const w = await promotedWorld("uploads");
    const { containers } = w.hosts.docker(OLD_IPV4);
    for (const [id, container] of containers) {
      if (container.name === "shop-db-1") containers.delete(id);
    }
    await w.merge();
    const refused = await caught(w.move({ empty: ["db"] }));
    expect(refused.hint).not.toContain("old primary");
    let summary: RetargetSummary | undefined;
    await w.move({
      confirmStart: async (shown) => {
        summary = shown;
        return true;
      },
    });
    expect(summary).toBeDefined();
    expect(summary?.warnings?.join(" ") ?? "").not.toContain(OLD_PRIMARY);
    await w.merge();
    expect(await w.move()).toMatchObject({ step: "switched", done: true });
    expect(await finishWarning(w)).not.toContain(OLD_PRIMARY);
  });

  it.each([
    {
      why: "a rollback",
      entry: { reason: "rollback", image: `sha256:${"c".repeat(64)}`, commit: "1".repeat(40) },
      ends: "`opscrew rollback --resume`",
    },
    {
      why: "a credential rotation",
      entry: { reason: "rotation", hash: "c".repeat(64) },
      ends: "`opscrew rotate`",
    },
  ])(
    "is refused before any change while the deploys are paused for $why",
    async ({ why, entry, ends }) => {
      const h = await moveHarness();
      const pause = JSON.stringify({ "shop/prod": { ...entry, since: SINCE } });
      h.github.variables.set(DEPLOY_PAUSED_VARIABLE, pause);
      const error = await caught(runRetarget(h.deps, { services: h.services }));
      expect(error.code).toBe("PHASE_PRECONDITION");
      expect(error.message).toContain(`paused since ${SINCE} for ${why}`);
      expect(error.message).toContain("Nothing was changed.");
      expect(error.hint).toContain(ends);
      expect(error.hint).toContain("Then run `opscrew retarget` again.");
      expect(h.events.filter((e) => ["approval", "apply"].includes(e.type))).toEqual([]);
      expect(h.github.secrets.size).toBe(0);
      expect(h.github.variables.get(DEPLOY_PAUSED_VARIABLE)).toBe(pause);
      expect((await readArtifact("plan", h.paths.files.plan)).retarget).toBeUndefined();
    },
  );
});
