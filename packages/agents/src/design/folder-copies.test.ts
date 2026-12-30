import { writeFile } from "node:fs/promises";
import {
  type DeployPlan,
  DeployPlanSchema,
  type StorageVolume,
  writeArtifact,
} from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { environmentPaths } from "../environments/paths";
import { writeEnvironmentRequirements } from "../environments/requirements";
import { recordPortainerConnection } from "../shared";
import { createTestPhaseDeps, euCatalog, makeRequirements, nextPostgresFacts } from "../testing";
import { keepFolderCopies } from "./folder-copies";
import { runDesign } from "./run";

type Copy = StorageVolume["snapshot"];

const copiesOf = ({ storage }: DeployPlan) => [
  storage?.files?.snapshot,
  storage?.volumes?.[0]?.snapshot,
];

/** `plan` with this choice on its kept folder and its volume; none without one. */
const choosing = (plan: DeployPlan, copy?: Copy) => {
  const snapshot = copy === undefined ? {} : { snapshot: copy };
  return DeployPlanSchema.parse({
    ...plan,
    storage: {
      files: { dir: "data", ...snapshot },
      volumes: [{ name: "mail", dir: "mail", ...snapshot }],
    },
  });
};

/** An app whose `opscrew/declared.yaml` names its folders, first without a choice. */
async function project() {
  const { paths } = await createTestPhaseDeps();
  const requirements = makeRequirements({ dnsProvider: "cloudflare", domain: "app.example.com" });
  await writeArtifact("architecture", paths.files.architecture, {
    schemaVersion: 1,
    generatedAt: "2026-10-11T09:00:00.000Z",
    generator: { tool: "opscrew", version: "0.0.0-test" },
    facts: nextPostgresFacts({ name: "shop", git: { defaultBranch: "main" } }),
    summary: "A shop.",
    risks: [],
    aiEnriched: false,
  });
  await writeArtifact("requirements", paths.files.requirements, requirements);
  const declare = (copy?: Copy) => {
    const snapshot = copy === undefined ? "" : `, snapshot: ${copy}`;
    return writeFile(
      paths.files.declared,
      [
        "schemaVersion: 1",
        "storage:",
        `  files: { dir: data${snapshot} }`,
        "  volumes:",
        `    - { name: mail, dir: mail${snapshot} }`,
        "",
      ].join("\n"),
    );
  };
  await declare();
  const design = async (environment = "prod") => {
    const deps = await createTestPhaseDeps({ root: paths.root, environment });
    const { plan, warnings } = await runDesign(deps, { catalog: euCatalog() });
    return { plan, warnings: warnings.join("\n"), said: deps.reporter.text() };
  };
  const write = (environment: string, plan: DeployPlan) =>
    writeArtifact("plan", environmentPaths(paths, environment).files.plan, plan);
  const staging = environmentPaths(paths, "staging");
  const stagingAnswers = { ...requirements, domain: "staging.example.com" };
  await writeEnvironmentRequirements(staging, stagingAnswers);
  /** Staging's answers name a Portainer, before its first design. */
  const stagingInPortainer = async (swarm: boolean) => {
    await writeEnvironmentRequirements(staging, {
      ...stagingAnswers,
      provider: "portainer",
      region: undefined,
    });
    await recordPortainerConnection(staging, {
      url: "https://portainer.example.com",
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
      redeploy: "updater",
      web: { mode: "tunnel" },
      ...(swarm ? { swarm } : {}),
    });
  };
  return { design, declare, write, stagingInPortainer };
}

describe("how a snapshot copies the app's folders, design after design", () => {
  it("keeps plan.yaml's choice when declared.yaml has the folders without one, in a single prod", async () => {
    const { design, declare, write } = await project();
    const { plan } = await design();
    expect(copiesOf(plan)).toEqual([undefined, undefined]);
    await write("prod", choosing(plan, "stopped"));

    for (let again = 0; again < 2; again += 1) {
      const kept = await design();
      expect(copiesOf(kept.plan)).toEqual(["stopped", "stopped"]);
      expect(kept.said).toContain(
        "Kept storage.files.snapshot stopped from opscrew/plan.yaml: it says how a snapshot copies data. For the default, remove it in opscrew/plan.yaml.",
      );
      expect(kept.said).toContain(
        "Kept storage.volumes.mail.snapshot stopped from opscrew/plan.yaml: it says how a snapshot copies mail. For the default, remove it in opscrew/plan.yaml.",
      );
    }

    await declare("none");
    const declared = await design();
    expect(copiesOf(declared.plan)).toEqual(["none", "none"]);
    expect(declared.said).not.toContain("Kept storage.files.snapshot");
  });

  it("keeps staging's own on prod's branch, and takes prod's without one", async () => {
    const { design, write } = await project();
    await write("prod", choosing((await design()).plan, "live"));
    const first = await design("staging");
    expect(first.plan.cicd.branch).toBe("main");
    expect(copiesOf(first.plan)).toEqual(["live", "live"]);
    expect(first.said).toContain(
      "Took storage.files.snapshot live from opscrew/plan.yaml: it says how a snapshot copies data. To choose another for this environment, set storage.files.snapshot in opscrew/environments/staging/plan.yaml.",
    );

    await write("staging", choosing(first.plan, "stopped"));
    const own = await design("staging");
    expect(copiesOf(own.plan)).toEqual(["stopped", "stopped"]);
    expect(own.said).toContain(
      "Kept storage.files.snapshot stopped from opscrew/environments/staging/plan.yaml: it says how a snapshot copies data. Without it there, this environment takes live from opscrew/plan.yaml.",
    );

    await write("staging", choosing(own.plan));
    expect(copiesOf((await design("staging")).plan)).toEqual(["live", "live"]);
  });

  it("never takes prod's stopped into a Portainer, and says what a snapshot does there", async () => {
    const { design, write, stagingInPortainer } = await project();
    await write("prod", choosing((await design()).plan, "stopped"));
    await stagingInPortainer(false);
    const first = await design("staging");
    expect(copiesOf(first.plan)).toEqual([undefined, undefined]);
    expect(first.warnings).toContain(
      "Left out storage.files.snapshot stopped from opscrew/plan.yaml: OpsCrew can't stop the app for a copy in a Portainer. A snapshot there copies data while the app runs, and a database in it may not open again after a restore. To choose that yourself, set storage.files.snapshot to live in opscrew/environments/staging/plan.yaml, or to none and back the folder up yourself.",
    );
    expect(first.warnings).toContain("Left out storage.volumes.mail.snapshot stopped");

    await write("staging", choosing(first.plan, "live"));
    const chosen = await design("staging");
    expect(copiesOf(chosen.plan)).toEqual(["live", "live"]);
    expect(chosen.warnings).not.toContain("Left out storage");
    // Prod's can't come in here, so without its own the environment has the default.
    expect(chosen.said).toContain(
      "For the default, remove it in opscrew/environments/staging/plan.yaml.",
    );
  });

  it("names none, not live, on a Docker Swarm in Portainer, where no snapshot holds a folder", async () => {
    const { design, write, stagingInPortainer } = await project();
    await write("prod", choosing((await design()).plan, "stopped"));
    await stagingInPortainer(true);
    const { plan, warnings } = await design("staging");
    expect(plan.target).toMatchObject({ provider: "portainer", swarm: true });
    expect(warnings).toContain(
      "Left out storage.files.snapshot stopped from opscrew/plan.yaml: OpsCrew can't stop the app for a copy in a Portainer. On a Docker Swarm there, no snapshot holds data: set storage.files.snapshot to none in opscrew/environments/staging/plan.yaml, which also lets scheduled snapshots of its databases run, and back the folder up yourself.",
    );
    expect(warnings).toContain(
      "On a Docker Swarm there, no snapshot holds mail: set storage.volumes.mail.snapshot to none in opscrew/environments/staging/plan.yaml, and back the folder up yourself.",
    );
    expect(warnings).not.toContain("snapshot to live");
  });

  it("takes prod's none at once when staging's own stopped can't come into a Portainer", async () => {
    const { design, write, stagingInPortainer } = await project();
    await write("prod", choosing((await design()).plan, "none"));
    await write("staging", choosing((await design("staging")).plan, "stopped"));
    await stagingInPortainer(false);
    const first = await design("staging");
    expect(copiesOf(first.plan)).toEqual(["none", "none"]);
    expect(first.warnings).toContain(
      "Left out storage.files.snapshot stopped from opscrew/environments/staging/plan.yaml: OpsCrew can't stop the app for a copy in a Portainer. This environment takes none from opscrew/plan.yaml instead. To choose another, set storage.files.snapshot in opscrew/environments/staging/plan.yaml.",
    );
    await write("staging", first.plan);
    expect(copiesOf((await design("staging")).plan)).toEqual(["none", "none"]);
  });

  it("keeps the choice of a renamed volume, found by its folder", async () => {
    const { design } = await project();
    const { plan } = await design();
    const previous = choosing(plan, "stopped");
    const renamed = DeployPlanSchema.parse({
      ...plan,
      storage: { volumes: [{ name: "vmail", dir: "mail" }] },
    });
    const kept = keepFolderCopies(renamed, previous, undefined);
    expect(kept.plan.storage?.volumes?.[0]?.snapshot).toBe("stopped");
    expect(kept.lines.join("\n")).toContain("Kept storage.volumes.vmail.snapshot stopped");
    // A volume of the same name counts first, also without a choice.
    const both = DeployPlanSchema.parse({
      ...plan,
      storage: {
        volumes: [
          { name: "vmail", dir: "old" },
          { name: "mail", dir: "mail", snapshot: "none" },
        ],
      },
    });
    expect(keepFolderCopies(renamed, both, undefined).plan.storage?.volumes?.[0]).toEqual({
      name: "vmail",
      dir: "mail",
    });
  });

  it.each(["stopped", "none", "live"] as const)(
    "names a %s that a hosting account can't take, unless it does that anyway",
    async (copy) => {
      const { design } = await project();
      const { plan } = await design();
      const hosting = {
        ...choosing(plan),
        target: { provider: "hosting", panel: "cpanel" },
      } as unknown as DeployPlan;
      const { plan: after, warnings } = keepFolderCopies(hosting, choosing(plan, copy), undefined);
      expect(copiesOf(after)).toEqual([undefined, undefined]);
      expect(warnings).toEqual(
        copy === "live"
          ? []
          : [
              `Left out storage.files.snapshot ${copy} from opscrew/plan.yaml: a hosting account has no such choice, and a snapshot there copies data while the app runs.`,
            ],
      );
    },
  );

  it("refuses a declared stopped in a Portainer, naming declared.yaml", async () => {
    const { design, declare, stagingInPortainer } = await project();
    await design();
    await stagingInPortainer(false);
    await declare("stopped");
    await expect(design("staging")).rejects.toThrow(
      /opscrew\/declared\.yaml declares what the plan cannot take:\s+- storage\.files\.snapshot: can't be "stopped" on a Portainer target/,
    );
  });
});
