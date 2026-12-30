import { join } from "node:path";
import type { PreviewGateFacts } from "@opscrew/connector-portainer";
import { OpsCrewError } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, writeArtifact } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { appPaths } from "../apps/list";
import { environmentPaths } from "../environments/paths";
import { SWARM_ID, swarmPlan } from "../portainer/__fixtures__/swarm";
import {
  type PortainerConnection,
  readPortainerConnection,
  recordPortainerConnection,
} from "../shared";
import { createTestPhaseDeps, gatePreviewTestPlan, PORTAINER_URL } from "../testing";
import { requireNoPreviewsOnSwarm, requirePreviewSwarm } from "./gate-neighbours";

const AGAIN = "opscrew provision --env preview";

async function failure(promise: Promise<unknown>): Promise<OpsCrewError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
}

/** The app's environment `name` on a Swarm in the user's Portainer. */
function environmentPlan(name: string): DeployPlan {
  const plan = swarmPlan({ deployed: true });
  return DeployPlanSchema.parse({
    ...plan,
    app: { ...plan.app, name: `shop-${name}` },
    environment: { name, deploySource: { from: "main" }, runner: "github" },
    infra: { ...plan.infra, dir: `opscrew/infra/${name}` },
    cicd: { ...plan.cicd, workflowPath: `.github/workflows/opscrew-deploy-${name}.yml` },
  });
}

const facts = (more: Partial<PreviewGateFacts> = {}): PreviewGateFacts => ({
  swarmId: SWARM_ID,
  unmanaged: false,
  others: [],
  containers: {},
  previews: [],
  previewVolumes: [],
  configs: [],
  volumes: [],
  ...more,
});

/**
 * A repository whose previews run on environment 3 of the user's Portainer, beside `environments`:
 * each at its own Portainer environment's number.
 */
async function world(
  environments: Record<string, number> = {},
  previews: Record<string, unknown> = {},
) {
  const deps = await createTestPhaseDeps({ environment: "preview" });
  const plan = gatePreviewTestPlan({ previews });
  await writeArtifact("plan", deps.paths.files.plan, plan);
  const connect = async (paths: typeof deps.paths, environmentId: number) => {
    await recordPortainerConnection(paths, {
      url: PORTAINER_URL,
      environmentId,
      environmentName: "local",
      arch: "amd64",
    });
  };
  await connect(deps.paths, 3);
  for (const [name, id] of Object.entries(environments)) {
    const paths = environmentPaths(deps.paths, name);
    await writeArtifact(
      "plan",
      paths.files.plan,
      name === "prod" ? swarmPlan({ deployed: true }) : environmentPlan(name),
    );
    await connect(paths, id);
  }
  const connection = (await readPortainerConnection(deps.paths)) as PortainerConnection;
  const check = (found: PreviewGateFacts) =>
    requirePreviewSwarm(deps.paths, plan, { facts: found, connection, again: AGAIN });
  return { deps, plan, check };
}

describe("what may run beside the preview gate (113, D7, term 6)", () => {
  it("takes a Swarm with nothing but Portainer, and says which containers the gate could reach", async () => {
    const { check } = await world();
    expect(
      await check(
        facts({
          others: [
            {
              name: "portainer",
              images: ["portainer/portainer-ce:2.45.2", "portainer/agent:2.45.2"],
            },
          ],
          containers: { "redis:8": 2, "portainer/portainer-ce:2.45.2": 1 },
        }),
      ),
    ).toEqual({ stacks: ["portainer"], containers: ["2 containers of redis:8"] });
  });

  it("refuses the Swarm prod is set up on, also while prod's stack isn't there", async () => {
    const { check } = await world({ prod: 3 });
    const error = await failure(check(facts()));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("prod");
    expect(error.message).toContain("never run beside production");
    expect(error.message).toContain("Nothing was changed.");
  });

  it("takes another Portainer environment than prod's", async () => {
    const { check } = await world({ prod: 4 });
    expect(await check(facts())).toEqual({ stacks: [], containers: [] });
  });

  it("refuses prod's Swarm by name, whatever runs there", async () => {
    const { check } = await world({}, { server: { environment: "dev" } });
    const deps = await createTestPhaseDeps({ environment: "preview" });
    const plan = gatePreviewTestPlan();
    const named = {
      ...plan,
      environment: {
        ...plan.environment,
        previews: { ...plan.environment?.previews, server: { environment: "prod" } },
      },
    } as DeployPlan;
    const connection = { url: PORTAINER_URL, environmentId: 3 } as PortainerConnection;
    const error = await failure(
      requirePreviewSwarm(deps.paths, named, { facts: facts(), connection, again: AGAIN }),
    );
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("Previews never run on prod's Docker Swarm");
    // A host that isn't there is no way in either.
    expect((await failure(check(facts()))).message).toContain("dev isn't on this Portainer");
  });

  it.each([
    ["another app's stack", { name: "crm", images: ["crm:1"] }, '"crm"'],
    ["dev's stack without the opt-in", { name: "opscrew-shop-dev", images: ["x:1"] }, "shop-dev"],
    ["a stack Portainer keeps stopped", { name: "crm", images: [] }, '"crm"'],
    [
      "a stack that only names itself Portainer",
      { name: "portainer", images: ["evil/portainer-ce:2"] },
      '"portainer"',
    ],
    [
      "Portainer beside something else",
      { name: "portainer", images: ["portainer/portainer-ce:2.45.2", "db:1"] },
      '"portainer"',
    ],
    [
      "an image that starts like Portainer's",
      { name: "tools", images: ["portainer/portainer-ce-tools:1"] },
      '"tools"',
    ],
  ])("refuses %s", async (_name, other, named) => {
    const { check } = await world({ dev: 3 });
    const error = await failure(check(facts({ others: [other] })));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain(named);
    expect(error.message).toContain("would control it too");
    expect(error.hint).toContain(`\`${AGAIN}\``);
  });

  it("says when a stack is only named like a preview", async () => {
    const { check } = await world();
    const error = await failure(
      check(facts({ others: [{ name: "opscrew-shop-preview-pr-7", images: ["x:1"] }] })),
    );
    expect(error.message).toContain("named like a preview but doesn't carry OpsCrew's label");
  });

  it("shares the Swarm of the environment the user named, and of no other", async () => {
    const { check } = await world({ dev: 3 }, { server: { environment: "dev" } });
    expect(await check(facts({ others: [{ name: "opscrew-shop-dev", images: ["x:1"] }] }))).toEqual(
      { stacks: ["opscrew-shop-dev"], containers: [] },
    );
    const error = await failure(
      check(
        facts({
          others: [
            { name: "opscrew-shop-dev", images: ["x:1"] },
            { name: "opscrew-shop", images: ["x:1"] },
          ],
        }),
      ),
    );
    expect(error.message).toContain('has "opscrew-shop", and');
  });

  it("never shares it once prod is there too", async () => {
    const { check } = await world({ dev: 3, prod: 3 }, { server: { environment: "dev" } });
    expect((await failure(check(facts()))).message).toContain("never run beside production");
  });

  it("finds prod of the repository's other apps too", async () => {
    const { deps, check } = await world();
    const paths = appPaths(deps.paths, "api", "prod");
    await writeArtifact("app", join(paths.artefactsDir, "app.yaml"), {
      schemaVersion: 1,
      dir: "api",
    });
    const prod = swarmPlan({ deployed: true });
    await writeArtifact("plan", paths.files.plan, { ...prod, app: { ...prod.app, key: "api" } });
    await recordPortainerConnection(paths, {
      url: PORTAINER_URL,
      environmentId: 3,
      environmentName: "local",
      arch: "amd64",
    });
    expect((await failure(check(facts()))).message).toContain("never run beside production");
  });
});

describe("an environment on a Swarm that runs previews (113, D7, term 6)", () => {
  const GATE = "opscrew-shop-preview-preview-gate";

  it.each([GATE, "opscrew-other-preview-preview-edge"])("refuses prod beside %s", async (stack) => {
    const { deps } = await world({ prod: 3 });
    const error = await failure(
      requireNoPreviewsOnSwarm(
        environmentPaths(deps.paths, "prod"),
        swarmPlan(),
        ["portainer", stack],
        "opscrew provision",
      ),
    );
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("runs the previews of");
    expect(error.hint).toContain("Give production another Docker Swarm");
  });

  it("refuses dev unless the app's previews chose its Swarm", async () => {
    const alone = await world({ dev: 3 });
    const dev = environmentPaths(alone.deps.paths, "dev");
    const check = (stacks: string[], paths = dev) =>
      requireNoPreviewsOnSwarm(
        paths,
        environmentPlan("dev"),
        stacks,
        "opscrew provision --env dev",
      );
    expect((await failure(check([GATE]))).hint).toContain("previews.server.environment");
    await check(["opscrew-shop-dev", "opscrew-shop-preview-gates", "preview-gate"]);

    const shared = await world({ dev: 3 }, { server: { environment: "dev" } });
    const paths = environmentPaths(shared.deps.paths, "dev");
    await check([GATE], paths);
    expect(
      (await failure(check([GATE, "opscrew-other-preview-preview-gate"], paths))).message,
    ).toContain('the previews of "other-preview"');
  });
});
