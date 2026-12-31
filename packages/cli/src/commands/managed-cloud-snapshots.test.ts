/**
 * `opscrew restore --drill` and `snapshot delete` of an app that AWS, Azure or Google Cloud runs, as
 * typed in a terminal (feature 104), with the cloud as a fake.
 */
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CLOUD_FACTS,
  DATA_TASK_OUTPUTS,
  fakeDatabaseServers,
  fakeRestorableDatabase,
  MANAGED_CLOUDS,
  managedCloudProject,
  ScriptedRunner,
} from "@opscrew/agents/testing";
import { claimLocalState, resolveProjectPaths } from "@opscrew/core";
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
    claimLocalState(resolveProjectPaths(project.root, { env: project.env }));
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

describe("a restore of the app's own database, as typed", () => {
  /** The app on AWS, and a run of the command with `more` services. */
  async function deployed() {
    project = await tempProject();
    claimLocalState(resolveProjectPaths(project.root, { env: project.env }));
    const fake = fakeRestorableDatabase();
    const made = await managedCloudProject("aws", {
      root: project.root,
      env: project.env,
      cloud: fake.cloud,
    });
    Object.assign(made.engine.outputs, DATA_TASK_OUTPUTS);
    const paths = resolveProjectPaths(project.root, { env: project.env });
    const values = join(paths.projectHomeDir, "generated_values.json");
    await mkdir(dirname(values), { recursive: true });
    await writeFile(values, JSON.stringify({ dbPassword: randomBytes(16).toString("hex") }));
    const github = { listWorkflowRuns: async () => [] } as unknown as NonNullable<
      NonNullable<CliServices["snapshot"]>["github"]
    >;
    const type = async (args: readonly string[], more: Partial<CliServices> = {}) => {
      const ctx = projectContext(project as TempProject);
      const snapshot = { ...made.services, sleep: async () => undefined, github };
      const runner = new ScriptedRunner((command, given) =>
        command === "git" && given.includes("get-url")
          ? { exitCode: 0, stdout: "https://github.com/acme/shop.git\n", stderr: "" }
          : { exitCode: 0, stdout: "", stderr: "" },
      );
      withServices(ctx, { snapshot, runner, ...more });
      const code = await run(ctx, "restore", ...args);
      return { code, said: `${ctx.output}${ctx.errors}`, errors: ctx.errors };
    };
    /** Runs `args` with the hash and the name an earlier run of it showed. */
    const approved = async (args: readonly string[], more: Partial<CliServices> = {}) => {
      const { errors } = await type(args);
      const hash = /--approve ([0-9a-f]{64})/.exec(errors)?.[1] ?? "no hash";
      return type([...args, "--confirm", "shop-api", "--approve", hash], more);
    };
    return { ...fake, cloud: made.cloud, type, approved };
  }

  it("runs with the hash and name an earlier run showed", async () => {
    const { live, servers, approved } = await deployed();
    const { code, said } = await approved(["backup-1"]);
    expect(code, said).toBe(0);
    expect(said).toContain("WHAT IS LOST");
    expect(said).toContain("opscrew verify");
    expect(live).toMatchObject({ data: "backup-1", open: true, at: "none" });
    expect(servers).toEqual([]);
  });

  it("Ctrl-C during the load says how to go on, and --undo puts back what the app had", async () => {
    const { live, servers, cloud, type, approved } = await deployed();
    let [stop, ended] = [() => {}, 0];
    const real = cloud.runDataTask as NonNullable<typeof cloud.runDataTask>;
    let answers = true;
    Object.assign(cloud, {
      runDataTask: async (input: Parameters<typeof real>[0]) => {
        const answer = await real(input);
        if (input.variables.DATA_JOB !== "copy" || !answers) return answer;
        answers = false;
        stop();
        return new Promise(() => {});
      },
    });
    const { code, said } = await approved(["backup-1"], {
      onStop: (handler) => {
        stop = handler;
        return () => {};
      },
      endProcess: () => {
        ended += 1;
      },
    });
    expect(code).toBe(2);
    expect(said).toContain("THE APP MAY NOT REACH ITS DATABASE");
    expect(said).toContain("opscrew restore --undo");
    expect(ended).toBe(1);
    expect(servers).toHaveLength(1);

    const undone = await approved(["--undo"]);
    expect(undone.code, undone.said).toBe(0);
    expect(live).toMatchObject({ data: "own", open: true, at: "none" });
    expect(servers).toEqual([]);
    expect((await type(["--undo"])).said).toContain("nothing to undo");
  });

  it("--files is refused for an app without files at the cloud, and changes nothing", async () => {
    const { live, type } = await deployed();
    const { code, errors } = await type(["backup-1", "--files"]);
    expect(code).not.toBe(0);
    expect(errors).toContain("there are no files to put back. Nothing was changed.");
    expect(live.data).toBe("own");
  });

  it("--undo takes no id and no option of a restore", async () => {
    const { type } = await deployed();
    for (const args of [
      ["backup-1", "--undo"],
      ["--undo", "--drill"],
      ["--undo", "--only", "db"],
      ["--undo", "--files"],
      ["--undo", "--approve", "abc"],
    ]) {
      const { code, errors } = await type(args);
      expect(code).toBe(2);
      expect(errors).toContain("opscrew restore --undo");
    }
  });
});
