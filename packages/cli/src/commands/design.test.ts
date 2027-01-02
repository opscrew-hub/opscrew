import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveProjectPaths } from "@opscrew/core";
import { readArtifact } from "@opscrew/plan-schema";
import { afterEach, describe, expect, it } from "vitest";
import { parse, stringify } from "yaml";
import {
  CANCEL,
  projectContext,
  run,
  ScriptedPrompts,
  type TempProject,
  tempProject,
} from "../ui/__fixtures__/harness";
import { CURRENT_MARKER, RECOMMENDED_MARKER } from "../ui/options";

let project: TempProject | undefined;
afterEach(async () => {
  await project?.cleanup();
  project = undefined;
});

const ANSWERS = [
  "expectedMonthlyUsers: <1k",
  "budgetMonthly: 30 EUR",
  "region: eu-central",
  "uptime: standard",
  "dataCriticality: important",
  "",
].join("\n");

/** A project with architecture.json and requirements.yaml written. */
async function prepared(example = "nextjs-postgres"): Promise<TempProject> {
  const p = await tempProject(example);
  await writeFile(path.join(p.dir, "answers.yaml"), ANSWERS);
  const ctx = projectContext(p);
  expect(await run(ctx, "analyze", "--no-ai")).toBe(0);
  expect(await run(ctx, "interview", "--answers", path.join(p.dir, "answers.yaml"))).toBe(0);
  return p;
}

async function planOf(p: TempProject) {
  const paths = resolveProjectPaths(p.root, { env: p.env });
  return parse(await readFile(paths.files.plan, "utf8"));
}

/** Option ids listed by a non-interactive run. */
function optionIds(output: string): string[] {
  return [...output.matchAll(/\((hetzner-[a-z0-9-]+)\): /g)].map((m) => m[1] as string);
}

describe("opscrew design", () => {
  it("uses the recommended option without a terminal and lists the others", async () => {
    project = await prepared();
    const ctx = projectContext(project);
    expect(await run(ctx, "design")).toBe(0);

    const plan = await planOf(project);
    expect(ctx.output).toContain(`Chose the recommended option, `);
    expect(ctx.output).toContain("opscrew design --option <id>");
    expect(ctx.output).toContain("opscrew adapt");
    expect(ctx.errors).toContain("HCLOUD_TOKEN is not set");
    expect(plan.codeChanges.length).toBeGreaterThan(0);
    // No live prices without a token: the fake fetch was never called.
    expect(ctx.fetchUrls).toEqual([]);
  });

  it("shows each component with its memory and its share of the server's price", async () => {
    project = await prepared();
    const ctx = projectContext(project);
    expect(await run(ctx, "design")).toBe(0);
    const shown = `${ctx.output}\n${ctx.errors}`;
    expect(shown).toMatch(/PostgreSQL 17 \(db, 512 MB\): /);
    expect(shown).toMatch(/Memory limits: the app 512 MB \(€\d+\.\d\d\/month\), db 512 MB \(€/);
  });

  it("says which entry to remove when app.env declares a name a service maps (#803)", async () => {
    project = await prepared();
    const { declared } = resolveProjectPaths(project.root, { env: project.env }).files;
    await writeFile(
      declared,
      [
        "schemaVersion: 1",
        "app:",
        "  env:",
        "    - name: DB_USER",
        "services:",
        "  - kind: postgres",
        "    name: db",
        "    variables: { user: DB_USER }",
        "",
      ].join("\n"),
    );
    const ctx = projectContext(project);
    expect(await run(ctx, "design")).not.toBe(0);
    const shown = `${ctx.output}\n${ctx.errors}`;
    expect(shown).toContain("app.env in opscrew/declared.yaml (line 4)");
    expect(shown).toContain("Remove DB_USER from app.env in opscrew/declared.yaml");
    expect(shown).not.toContain("went wrong");
  });

  it("takes --option <id>", async () => {
    project = await prepared();
    const first = projectContext(project);
    expect(await run(first, "design")).toBe(0);
    const ids = optionIds(first.output);
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const other = ids[ids.length - 1] as string;

    const ctx = projectContext(project);
    expect(await run(ctx, "design", "--option", other)).toBe(0);
    expect(ctx.output).not.toContain("Chose the recommended option");
    const plan = await planOf(project);
    expect(JSON.stringify(plan)).toContain(other.split("-")[2] as string);
  });

  it("keeps the recorded option without a terminal, marks it in one, and stops once the plan left it (feature 098)", async () => {
    project = await prepared();
    const first = projectContext(project);
    expect(await run(first, "design")).toBe(0);
    expect(first.output).toContain("Chose the recommended option, ");
    const ids = optionIds(first.output);
    const other = ids[ids.length - 1] as string;
    expect(await run(projectContext(project), "design", "--option", other)).toBe(0);
    expect((await planOf(project)).designOption).toBe(other);

    const again = projectContext(project);
    expect(await run(again, "design")).toBe(0);
    expect(again.output).toContain(`Kept the recorded option, ${other}.`);
    expect(again.output).not.toContain("Chose the recommended option");
    expect((await planOf(project)).designOption).toBe(other);

    const prompts = new ScriptedPrompts([other]);
    const asked = projectContext(project, { interactive: true, services: { prompts } });
    expect(await run(asked, "design")).toBe(0);
    const hints = prompts.calls[0]?.options?.map(({ value, hint }) => [
      value,
      hint?.includes(CURRENT_MARKER),
    ]);
    expect(hints).toEqual(ids.map((id) => [id, id === other]));

    const paths = resolveProjectPaths(project.root, { env: project.env });
    const plan = await planOf(project);
    plan.target.serverType = "cx53";
    await writeFile(paths.files.plan, stringify(plan));
    const before = await readFile(paths.files.plan, "utf8");
    const stopped = projectContext(project);
    expect(await run(stopped, "design")).not.toBe(0);
    expect(stopped.errors).toContain("The plan was not changed.");
    expect(stopped.errors).toContain("opscrew design --option <id>");
    expect(await readFile(paths.files.plan, "utf8")).toBe(before);
  });

  it("shows the builder, the deploy strategy and the supply-chain settings with their reasons", async () => {
    project = await prepared();
    const ctx = projectContext(project);
    expect(await run(ctx, "design")).toBe(0);
    expect(ctx.output).toContain("Image builder: generated-dockerfile. OpsCrew has a Dockerfile");
    expect(ctx.output).toContain("Deploys: rolling. New versions start next to the running one");
    expect(ctx.output).toContain("  Image signing: off (the default).");
    expect(ctx.output).toContain("  Deploy tags: off (the default).");
    expect(ctx.output).toContain("  Image retention: keeps the newest 10 deployed images");
    // Before the next step.
    expect(ctx.output.indexOf("Image retention:")).toBeLessThan(
      ctx.output.indexOf("Next: run `opscrew adapt`"),
    );
  });

  it("keeps the builder, strategy and supply-chain settings set in plan.yaml", async () => {
    project = await prepared();
    expect(await run(projectContext(project), "design")).toBe(0);
    const paths = resolveProjectPaths(project.root, { env: project.env });
    const plan = await planOf(project);
    plan.app.build = { ...plan.app.build, builder: "railpack", chosen: "user" };
    plan.deploy = { strategy: "recreate", drainSeconds: 45 };
    plan.supplyChain = { sign: true };
    plan.cicd.deployTags = { enabled: true, release: false };
    plan.cicd.imageRetention = { enabled: true, keep: 5 };
    await writeFile(paths.files.plan, stringify(plan));

    const ctx = projectContext(project);
    expect(await run(ctx, "design")).toBe(0);
    const kept = await planOf(project);
    expect(kept.app.build).toMatchObject({ builder: "railpack", chosen: "user" });
    expect(kept.deploy).toMatchObject({ strategy: "recreate", drainSeconds: 45 });
    expect(kept.supplyChain).toEqual({ sign: true });
    expect(kept.cicd.deployTags).toEqual({ enabled: true, release: false });
    expect(kept.cicd.imageRetention).toEqual({ enabled: true, keep: 5 });
    expect(ctx.output).toContain(
      "Image builder: railpack. You chose Railpack in opscrew/plan.yaml (app.build.builder).",
    );
    expect(ctx.output).toContain(
      "Deploys: recreate. You chose recreate in opscrew/plan.yaml (deploy.strategy).",
    );
    expect(ctx.output).toContain("  Image signing: on.");
    expect(ctx.output).toContain("  Deploy tags: on. Each healthy deploy tags its commit");
    expect(ctx.output).toContain("  Image retention: keeps the newest 5 deployed images");
  });

  it("fails with the valid ids for an unknown --option", async () => {
    project = await prepared();
    const ctx = projectContext(project);
    expect(await run(ctx, "design", "--option", "nope")).toBe(2);
    expect(ctx.errors).toContain('There is no design option "nope".');
    expect(ctx.errors).toContain("Choose one of: hetzner-");
  });

  it("shows the cost table in a terminal and plans the chosen option", async () => {
    project = await prepared();
    const probe = projectContext(project);
    expect(await run(probe, "design")).toBe(0);
    const ids = optionIds(probe.output);
    const choice = ids[ids.length - 1] as string;

    const prompts = new ScriptedPrompts([choice]);
    const ctx = projectContext(project, { interactive: true, services: { prompts } });
    expect(await run(ctx, "design")).toBe(0);
    expect(ctx.output).toContain("Your budget: €30.00 per month");
    expect(ctx.output).toContain(RECOMMENDED_MARKER);
    expect(ctx.output).toMatch(/Per month\s+Budget/);
    expect(ctx.output).toContain("Prices: ");
    const call = prompts.calls[0];
    expect(call?.kind).toBe("select");
    expect(call?.options?.map((o) => o.value)).toEqual(ids);
    expect(call?.initial).not.toBe(choice);
    expect(ctx.output).not.toContain("Chose the recommended option");
    expect(ctx.output).toContain(`Wrote opscrew/plan.yaml`);
  });

  it("writes no plan when the choice is cancelled", async () => {
    project = await prepared();
    const prompts = new ScriptedPrompts([CANCEL]);
    const ctx = projectContext(project, { interactive: true, services: { prompts } });
    expect(await run(ctx, "design")).toBe(1);
    expect(ctx.errors).toContain("You cancelled the choice");
    await expect(planOf(project)).rejects.toThrow();
  });

  it("accepts --app . --env prod on a brand-new app before plan.yaml exists, while rejecting invalid names", async () => {
    project = await prepared();
    for (const invalid of ["../bad", "UPPER"]) {
      const bad = projectContext(project);
      expect(await run(bad, "design", "--app", ".", "--env", invalid)).toBe(2);
      expect(bad.errors).toContain("is not valid");
    }

    const ctx = projectContext(project);
    expect(await run(ctx, "design", "--app", ".", "--env", "prod")).toBe(0);
    const plan = await planOf(project);
    expect(plan.app.name).toBeTruthy();
    expect(plan.environment?.name).toBeUndefined();
  });

  it("bootstraps a non-prod environment first with --env staging, rejects unknown envs on other commands, and adds prod later", async () => {
    project = await prepared();
    const stagingCtx = projectContext(project);
    expect(await run(stagingCtx, "design", "--env", "staging")).toBe(0);
    const stagingPaths = resolveProjectPaths(project.root, {
      env: project.env,
      environment: "staging",
    });
    const stagingPlan = await readArtifact("plan", stagingPaths.files.plan);
    expect(stagingPlan.environment?.name).toBe("staging");
    expect(stagingPlan.app.name).toMatch(/-staging$/);
    expect(stagingPlan.infra.dir).toBe("opscrew/infra/staging");
    expect(stagingPlan.cicd.workflowPath).toBe(".github/workflows/opscrew-deploy-staging.yml");
    await expect(planOf(project)).rejects.toThrow();

    // Non-design commands still reject unknown environments (including prod when only staging exists).
    const unknownStatus = projectContext(project);
    expect(await run(unknownStatus, "status", "--env", "prod")).toBe(2);
    expect(unknownStatus.errors).toContain(
      'The app has no environment "prod". Its environments: "staging".',
    );

    // Once staging exists, design --env dev is refused (new non-prod envs go through `env add`).
    const designNewDev = projectContext(project);
    expect(await run(designNewDev, "design", "--env", "dev")).toBe(2);
    expect(designNewDev.errors).toContain("opscrew env add dev");

    // env list shows staging cleanly.
    const listCtx = projectContext(project);
    expect(await run(listCtx, "env", "list")).toBe(0);
    expect(listCtx.output).toContain("staging");

    // env add dev works beside staging before prod exists.
    const devCtx = projectContext(project);
    expect(await run(devCtx, "env", "add", "dev", "--target", "hetzner")).toBe(0);
    const devPaths = resolveProjectPaths(project.root, { env: project.env, environment: "dev" });
    const devPlan = await readArtifact("plan", devPaths.files.plan);
    expect(devPlan.environment?.name).toBe("dev");
    expect(devPlan.app.name).toBe(`${stagingPlan.app.name.replace(/-staging$/, "")}-dev`);

    // Adding prod later via design --env prod creates opscrew/plan.yaml beside staging and dev.
    const prodCtx = projectContext(project);
    expect(await run(prodCtx, "design", "--env", "prod")).toBe(0);
    const prodPlan = await planOf(project);
    expect(prodPlan.environment?.name).toBeUndefined();
    expect(stagingPlan.app.name).toBe(`${prodPlan.app.name}-staging`);

    // Removing staging works cleanly too.
    const removeCtx = projectContext(project);
    expect(await run(removeCtx, "env", "remove", "staging", "--confirm", "staging")).toBe(0);
    await expect(readArtifact("plan", stagingPaths.files.plan)).rejects.toThrow();
  });

  it("asks for the earlier steps when they have not run", async () => {
    project = await tempProject("static-vite");
    const ctx = projectContext(project);
    expect(await run(ctx, "design")).toBe(1);
    expect(ctx.errors).toMatch(/architecture\.json/);
  });

  it("supports --encrypt-data, keeps it on a later design, and turns it off with --no-encrypt-data (081)", async () => {
    project = await prepared();
    const onCtx = projectContext(project);
    expect(await run(onCtx, "design", "--encrypt-data")).toBe(0);
    const onPlan = await planOf(project);
    expect(onPlan.dataEncryption).toEqual({ backing: "volume", sizeGb: 20 });
    expect(onCtx.output).toMatch(/Data encryption: LUKS2 \(volume, 20 GB, about .+\/month\)\./);
    expect(onCtx.output).toContain(
      "After a reboot, the data stays locked until the next deploy, the scheduled check (every 60 minutes) or `opscrew unlock` opens it; until then the site answers 503.",
    );

    // Later design without flag keeps the plan's own dataEncryption.
    const keepCtx = projectContext(project);
    expect(await run(keepCtx, "design")).toBe(0);
    const keptPlan = await planOf(project);
    expect(keptPlan.dataEncryption).toEqual({ backing: "volume", sizeGb: 20 });

    // --no-encrypt-data removes dataEncryption for this environment.
    const offCtx = projectContext(project);
    expect(await run(offCtx, "design", "--no-encrypt-data")).toBe(0);
    const offPlan = await planOf(project);
    expect(offPlan.dataEncryption).toBeUndefined();
    expect(offCtx.output).not.toContain("Data encryption:");
  });
});
