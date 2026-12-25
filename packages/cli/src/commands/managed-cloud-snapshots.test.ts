/**
 * `opscrew restore --drill` and `snapshot delete` of an app that AWS, Azure or Google Cloud runs, as
 * typed in a terminal (feature 104), with the cloud as a fake.
 */
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  MANAGED_CLOUDS,
  managedCloudProject,
} from "@opscrew/agents/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CliServices, withServices } from "../deps";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";

// The program would put the real packages in the place of the fakes.
vi.mock("../bundled-providers", () => ({ registerBundledManagedProviders: () => undefined }));

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

describe.each(MANAGED_CLOUDS)("the snapshot commands on %s", (id) => {
  const { name } = CLOUD_FACTS[id];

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
    expect(await run(second.ctx, "restore", "--drill", ...flags), second.ctx.errors).toBe(0);
    // In a script, what was approved is shown before the report.
    const { output } = second.ctx;
    expect(JSON.parse(output.slice(output.indexOf("\n{\n")))).toMatchObject({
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
    expect(await run(second.ctx, "restore", "--drill", ...flags), second.ctx.errors).toBe(1);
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
    expect(
      await run(two.ctx, "snapshot", "delete", "backup-1", "--confirm", "backup-1"),
      two.ctx.errors,
    ).toBe(0);
    expect(cloud.calls.map(({ method }) => method)).toContain("deleteSnapshot");
  });
});
