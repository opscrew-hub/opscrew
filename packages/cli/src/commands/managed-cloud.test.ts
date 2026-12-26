/**
 * The commands of an app that AWS, Azure or Google Cloud runs, as typed in a terminal (issue #531):
 * what OpsCrew doesn't do there is refused plainly, before anything is read or changed.
 */
import type { DestroyOptions, DestroyResult, PhaseDeps } from "@opscrew/agents";
import {
  CLOUD_FACTS,
  MANAGED_CLOUDS,
  managedCloudProject,
  withAppSecret,
  writeManagedState,
} from "@opscrew/agents/testing";
import { resolveProjectPaths } from "@opscrew/core";
import { writeArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { projectContext, run, type TempProject, tempProject } from "../ui/__fixtures__/harness";
import { runDestroyCommand } from "./destroy";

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
    ["restore", "--server", "123456"],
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

describe.each(MANAGED_CLOUDS)("109 the flags for the app's bucket on %s", (id) => {
  const type = {
    aws: "aws_s3_bucket",
    azure: "azurerm_storage_account",
    gcp: "google_storage_bucket",
  }[id];
  async function deployed() {
    project = await tempProject();
    const { plan } = await managedCloudProject(id, { deployed: false, edit: withAppSecret });
    const paths = resolveProjectPaths(project.root, { env: project.env });
    await writeArtifact("plan", paths.files.plan, plan);
    const attributes = { name: "the-apps-files", bucket: "the-apps-files" };
    const instances = [{ schema_version: 0, attributes }];
    await writeManagedState({ paths }, plan, {
      resources: [
        { mode: "managed", type, name: id === "aws" ? "uploads" : "app", provider: "", instances },
      ],
    });
    return projectContext(project);
  }

  it("destroy takes --delete-data, and passes it on", async () => {
    const asked: DestroyOptions[] = [];
    const destroy = async (_deps: PhaseDeps, options: DestroyOptions): Promise<DestroyResult> => {
      asked.push(options);
      return { destroyed: [], secretsRemoved: [], remaining: ["The bucket stays."] };
    };
    const ctx = await deployed();
    await runDestroyCommand(ctx, { deleteData: true, confirm: ["shop-api"] }, destroy);
    expect(asked).toMatchObject([{ deleteData: true }]);
    await expect(
      runDestroyCommand(ctx, { undoHost: true, confirm: ["shop-api"] }, destroy),
    ).rejects.toMatchObject({ exitCode: 2 });
    expect(ctx.errors).toContain("--undo-host applies only to a server you already own");
    expect(asked).toHaveLength(1);
  });

  it("provision takes the bucket's name with --confirm, and no other", async () => {
    const hash = "a".repeat(64);
    const script = ["provision", "--approve", hash, "--confirm"];
    const ctx = await deployed();
    await run(ctx, ...script, "the-apps-files");
    expect(ctx.errors).not.toContain("does not match");
    const other = projectContext(project as TempProject);
    await run(other, ...script, "somebody-elses-files");
    expect(other.errors).toContain("--confirm somebody-elses-files does not match");
  });
});
