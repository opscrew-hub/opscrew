import { DeployPlanSchema, readArtifact, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { nativeServersPlan } from "../provision/__fixtures__/native-servers";
import { runProvision } from "../provision/run";
import { moveWorld, READ_ENCRYPTED_NAMES } from "./__fixtures__/world";

type World = Awaited<ReturnType<typeof moveWorld>>;

/** A world whose move has switched: the app on data, the old copy stopped on the app's server. */
async function switched(): Promise<World> {
  const w = await moveWorld({ step: "switched" });
  w.servers.app.running.delete("db");
  w.servers.app.env = w.env.after;
  w.servers.data.data.set("db", "rows of the shop");
  return w;
}

describe("opscrew provision --finish-move", () => {
  it("deletes the old copy's container and data after the typed name, then clears the move", async () => {
    const w = await switched();
    await runProvision(w.deps, { finishMove: true, services: w.services });

    expect(w.servers.app.deleted).toEqual(["db"]);
    expect(w.servers.app.data.has("db")).toBe(false);
    expect(w.servers.data.data.get("db")).toBe("rows of the shop");
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.move).toBeUndefined();
    expect(plan.deployment.placement).toEqual({ db: "data" });
    expect(plan.servers?.map((s) => s.name)).toEqual(["data"]);

    const [request] = w.handler.requests;
    expect(request).toMatchObject({
      kind: "remote-exec",
      title: "Delete the old copy of db and its data on the app's server",
      allowDestroy: true,
      confirmPhrase: "db",
    });
    // The app's settings read first; then a fixed command: the container if any, then the folder
    // as root in the pinned Caddy image.
    const [read, names, deleted] = w.servers.app.calls;
    expect(read).toBe("cat /srv/apps/shop/app.env");
    expect(names).toBe(READ_ENCRYPTED_NAMES);
    expect(deleted).toMatch(
      /^ids=\$\(docker ps -aq --filter label=com\.docker\.compose\.project=shop --filter label=com\.docker\.compose\.service=db\) && \{ \[ -z "\$ids" \] \|\| docker rm -f \$ids > \/dev\/null; \} && docker run --rm --network none --user 0:0 --entrypoint rm -v \/srv\/data\/shop:\/d caddy:\S+ -rf \/d\/db$/,
    );
    expect(request?.details).toContain(deleted);
    expect(w.deps.audit.entries).toContainEqual(
      expect.objectContaining({
        kind: "remote-exec",
        action: "delete the old copy of db",
        target: "server app",
        decision: "approved",
      }),
    );
  });

  it("warns before the typed name when copies on other servers may have written to the old copy", async () => {
    const w = await switched();
    const said: string[] = [];
    const plan = DeployPlanSchema.parse({ ...w.plan, app: { ...w.plan.app, servers: ["data"] } });
    await writeArtifact("plan", w.deps.paths.files.plan, plan);
    const request = w.handler.request.bind(w.handler);
    w.handler.request = (asked) => {
      said.push(w.deps.reporter.text());
      return request(asked);
    };
    await runProvision(w.deps, { finishMove: true, services: w.services });
    expect(said[0]).toContain(
      "shop also runs on server data. If it did during this move, what ran there wrote to the old copy of db until the next deploy, and those writes may be missing on server data. The old copy on the app's server still has them: check, and copy over what is missing, before you type db.",
    );
  });

  it("050: deletes the old copy's pooler with its database, in the same fixed command", async () => {
    const w = await moveWorld({ step: "switched", pooler: true });
    w.servers.app.running.delete("db");
    w.servers.app.running.add("db-pooler");
    w.servers.app.env = w.env.after;
    w.servers.app.release = w.release.after;
    w.servers.app.workers = w.workers.after;
    await runProvision(w.deps, { finishMove: true, services: w.services });

    expect(w.servers.app.deleted).toEqual(["db", "db-pooler"]);
    expect(w.servers.app.running.has("db-pooler")).toBe(false);
    const deleted = w.servers.app.calls.find((call) => call.startsWith("ids="));
    expect(deleted).toMatch(
      /^ids=\$\(docker ps -aq --filter label=com\.docker\.compose\.project=shop --filter label=com\.docker\.compose\.service=db; docker ps -aq --filter label=com\.docker\.compose\.project=shop --filter label=com\.docker\.compose\.service=db-pooler\) && \{ \[ -z "\$ids" \] \|\| docker rm -f \$ids > \/dev\/null; \} && docker run --rm --network none --user 0:0 --entrypoint rm -v \/srv\/data\/shop:\/d caddy:\S+ -rf \/d\/db$/,
    );
    const [request] = w.handler.requests;
    expect(request?.details).toContain(
      "Its old copy on the app's server is deleted for good: its container and its pooler's (db-pooler), if one is left, and its data folder /srv/data/shop/db.",
    );
    expect(request?.details).toContain(deleted);
  });

  it("is refused without the typed service name, deleting nothing", async () => {
    const w = await switched();
    w.answers.typed = "app";
    const error = await runProvision(w.deps, { finishMove: true, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "APPROVAL_REFUSED",
      message: expect.stringMatching(/^The old copy of db on the app's server was not deleted/),
      hint: "Run `opscrew provision --finish-move` again and type db to confirm.",
    });
    expect(w.servers.app.calls).toEqual(["cat /srv/apps/shop/app.env", READ_ENCRYPTED_NAMES]);
    expect(w.servers.app.data.get("db")).toBe("rows of the shop");
    const plan = await readArtifact("plan", w.deps.paths.files.plan);
    expect(plan.move?.step).toBe("switched");
  });

  it("is refused while the move has not switched, before asking anything", async () => {
    for (const step of ["started", "deployed"] as const) {
      const w = await moveWorld({ step });
      const error = await runProvision(w.deps, { finishMove: true, services: w.services }).catch(
        (e: unknown) => e,
      );
      expect(error).toMatchObject({
        code: "PHASE_PRECONDITION",
        message:
          "The app still uses db on the app's server: its move to server data has not switched yet, so OpsCrew keeps it. Nothing was deleted.",
      });
      expect(w.handler.requests).toEqual([]);
      expect(w.servers.app.calls).toEqual([]);
    }
  });

  it("is refused while the app's settings use the old copy, before asking anything", async () => {
    const w = await switched();
    w.servers.app.env = w.env.before;
    const error = await runProvision(w.deps, { finishMove: true, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "The app's settings (app.env) on the app's server use db's old copy on the app's server, not the one on server data, so OpsCrew keeps the old copy. Nothing was deleted.",
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.app.deleted).toEqual([]);
    expect((await readArtifact("plan", w.deps.paths.files.plan)).move?.step).toBe("switched");
  });

  it("takes a server that runs nothing else out of the plan, for the next provision to delete", async () => {
    const w = await moveWorld({ step: "switched" });
    // The service moved back from data to the app's server: data holds only its old copy.
    const plan = DeployPlanSchema.parse({
      ...w.plan,
      services: w.plan.services.map(({ server: _server, ...service }) => service),
      deployment: { ...w.plan.deployment, placement: { db: "data" } },
      move: { ...w.plan.move, from: "data", to: "app" },
    });
    await writeArtifact("plan", w.deps.paths.files.plan, plan);

    await runProvision(w.deps, { finishMove: true, services: w.services });
    expect(w.servers.data.deleted).toEqual(["db"]);
    const after = await readArtifact("plan", w.deps.paths.files.plan);
    expect(after.servers).toBeUndefined();
    expect(after.network?.members.map((m) => m.name)).toEqual(["app"]);
    expect(after.deployment.placement).toEqual({ db: "app" });
    expect(w.handler.requests[0]?.details).toContain(
      "Server data runs nothing else, so it leaves servers: the next `opscrew provision` deletes it, after you type its name.",
    );
  });

  it("is refused for a native LinuxGSM game, before asking or reading anything (093, D7)", async () => {
    const w = await switched();
    const { plan } = nativeServersPlan({ host: "hetzner", game: "armarserver" });
    await writeArtifact(
      "plan",
      w.deps.paths.files.plan,
      DeployPlanSchema.parse({
        ...plan,
        deployment: {
          lastApplyAt: "2026-12-17T08:00:00.000Z",
          firstDeployAt: "2026-12-17T09:00:00.000Z",
          placement: { db: "data" },
        },
        move: { service: "db", from: "app", to: "data", step: "switched", copy: "dump" },
      }),
    );
    const error = await runProvision(w.deps, { finishMove: true, services: w.services }).catch(
      (e: unknown) => e,
    );
    expect(error).toMatchObject({
      code: "PHASE_PRECONDITION",
      message:
        "shop runs a LinuxGSM game, and OpsCrew doesn't move its services between servers, so it deletes no old copy of db. Nothing was deleted.",
      hint: "Remove move from opscrew/plan.yaml, then run `opscrew status` to see where each service runs.",
    });
    expect(w.handler.requests).toEqual([]);
    expect(w.servers.app.calls).toEqual([]);
    expect(w.servers.app.data.get("db")).toBeDefined();
  });
});
