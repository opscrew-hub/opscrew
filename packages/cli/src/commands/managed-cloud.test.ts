/**
 * The commands of an app that AWS, Azure or Google Cloud runs, as typed in a terminal (issue #531):
 * what OpsCrew doesn't do there is refused plainly, before anything is read or changed.
 */
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  MANAGED_CLOUDS,
  managedCloudProject,
  withAppSecret,
} from "@opscrew/agents/testing";
import { resolveProjectPaths } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { type CliServices, withServices } from "../deps";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

describe.each(MANAGED_CLOUDS)("the commands on %s", (id) => {
  const { name } = CLOUD_FACTS[id];

  /** Runs `args` in a project whose plan puts the app on the cloud. */
  async function command(...args: string[]) {
    project = await tempProject();
    const { plan } = await managedCloudProject(id, { deployed: false, edit: withAppSecret });
    const paths = resolveProjectPaths(project.root, { env: project.env });
    await writeArtifact("plan", paths.files.plan, plan);
    const ctx = projectContext(project);
    const code = await run(ctx, ...args);
    return { code, output: ctx.output, errors: ctx.errors };
  }

  it("status --ip says there is no server address", async () => {
    const { code, errors } = await command("status", "--ip");
    expect(code).not.toBe(0);
    expect(errors).toContain(`The app runs on ${name}'s managed services`);
  });

  it.each([
    ["restore", "20261011T110000Z"],
    ["restore", "--server", "20261011T110000Z"],
    ["snapshot", "--server"],
    ["snapshot", "schedule", "off"],
    ["snapshot", "drill", "schedule", "on"],
  ])("%s %s is refused with where to do it", async (...args) => {
    const { code, errors } = await command(...args);
    expect(code).not.toBe(0);
    expect(errors).toContain(`on ${name}. Nothing was changed.`);
    expect(errors).toMatch(/opscrew (snapshot|restore --drill)/);
  });

  it.each([
    ["dns"],
    ["promote", "--to", "prod"],
    ["db", "promote"],
    ["db", "replica", "rebuild"],
    ["portainer", "enable"],
    ["values", "unset", "APP_SECRET"],
    ["unlock"],
    ["rotate", "deploy-key"],
  ])("%s %s is refused with what to do instead, never as not deployed", async (...args) => {
    const { code, errors } = await command(...args);
    expect(code).not.toBe(0);
    expect(errors).toContain(`on ${name}. Nothing was changed.`);
    expect(errors).not.toMatch(/not (deployed|provisioned)|isn't set up|bug/i);
  });

  /** The app deployed on the cloud with a data task, and its database servers. */
  async function deployed(options: Parameters<typeof fakeDatabaseServers>[0] = {}) {
    project = await tempProject();
    const fake = fakeDatabaseServers(options);
    const made = await managedCloudProject(id, {
      root: project.root,
      env: project.env,
      cloud: fake.cloud,
    });
    Object.assign(made.engine.outputs, DATA_TASK_OUTPUTS);
    const context = () => {
      const ctx = projectContext(project as TempProject);
      const snapshot = { ...made.services, sleep: async () => undefined };
      return { ctx, set: (more: Partial<CliServices>) => withServices(ctx, { snapshot, ...more }) };
    };
    return { ...fake, ...made, context };
  }

  it("a drill runs in a script with the hash and name an earlier run showed", async () => {
    const { context, servers, cloud } = await deployed();
    const first = context();
    first.set({});
    expect(await run(first.ctx, "restore", "--drill")).not.toBe(0);
    const hash = /--approve ([0-9a-f]{64})/.exec(first.ctx.errors)?.[1] ?? "";
    expect(cloud.calls.map(({ method }) => method)).not.toContain("makeDatabaseCopy");

    const second = context();
    second.set({});
    const flags = ["--confirm", "shop-api-drill", "--approve", hash, "--json"];
    expect(await run(second.ctx, "restore", "--drill", ...flags)).toBe(0);
    expect(JSON.parse(second.ctx.output)).toMatchObject({
      id: "backup-1",
      outcome: "healthy",
      removal: "removed",
      where: `on ${name}`,
    });
    expect(servers).toEqual([]);
  });

  it("Ctrl-C deletes the drill's server before OpsCrew ends", async () => {
    const { context, servers, cloud } = await deployed();
    const first = context();
    first.set({});
    await run(first.ctx, "restore", "--drill");
    const hash = /--approve ([0-9a-f]{64})/.exec(first.ctx.errors)?.[1] ?? "";
    let [stop, ended] = [() => {}, 0];
    const second = context();
    second.set({
      onStop: (handler) => {
        stop = handler;
        return () => {};
      },
      endProcess: () => {
        ended += 1;
      },
    });
    // The user stops while the cloud still sets the password.
    Object.assign(cloud, {
      setDatabasePassword: () => {
        stop();
        return new Promise(() => {});
      },
    });
    const flags = ["--confirm", "shop-api-drill", "--approve", hash];
    expect(await run(second.ctx, "restore", "--drill", ...flags)).toBe(1);
    expect(`${second.ctx.output}${second.ctx.errors}`).toContain("Stopping: OpsCrew deletes");
    expect(servers).toEqual([]);
    expect(ended).toBe(1);
  });

  it("snapshot delete needs the id typed, in a script with --confirm", async () => {
    const { context, cloud } = await deployed();
    const one = context();
    one.set({});
    expect(await run(one.ctx, "snapshot", "delete", "backup-1", "--yes")).not.toBe(0);
    expect(cloud.calls.map(({ method }) => method)).not.toContain("deleteSnapshot");
    const two = context();
    two.set({});
    expect(await run(two.ctx, "snapshot", "delete", "backup-1", "--confirm", "backup-1")).toBe(0);
    expect(cloud.calls.map(({ method }) => method)).toContain("deleteSnapshot");
  });

  it("snapshot schedule on --keep changes the plan and names the next command", async () => {
    const { code, output } = await command("snapshot", "schedule", "on", "--keep", "9");
    expect(code).toBe(0);
    expect(output).toContain("9 days");
    expect(output).toContain("opscrew provision");
  });

  it("values list says where the values are, never that provision records them here", async () => {
    const { code, output } = await command("values", "list");
    expect(code).toBe(0);
    expect(output).toContain("APP_SECRET");
    expect(output).toContain(name);
    expect(output).not.toContain("Set/unset status is only available");
  });

  it("rotate lists the app's secrets, and needs the app provisioned to write one", async () => {
    const list = await command("rotate");
    expect(list.code).toBe(0);
    expect(list.output).toContain(`The app's secrets on ${name} (`);
    await project?.cleanup();
    const one = await command("rotate", "app:APP_SECRET");
    expect(one.code).not.toBe(0);
    expect(one.errors).toContain(`This computer holds no state of prod's resources on ${name}`);
  });
});
