import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { PreviewGateFacts } from "@opscrew/connector-portainer";
import { OpsCrewError, type ProjectPaths, tfstateFile } from "@opscrew/core";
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
import {
  requireNoPreviewsBesideProd,
  requireNoPreviewsOnSwarm,
  requireNoStrandedGate,
  requirePreviewSwarm,
} from "./gate-neighbours";
import { previewGateTokenFile } from "./gate-tokens";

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

const APPLIED = "2026-12-01T10:00:00.000Z";
/** What a deployment's record says after `opscrew destroy`. */
const DESTROYED = { lastApplyAt: APPLIED, destroyedAt: "2026-12-02T10:00:00.000Z" };
/** A state with one resource, and what a destroy leaves of it. */
const HELD = { resources: [{ type: "cloudflare_dns_record" }] };
const EMPTIED = { resources: [] };

async function writeFiles(files: Record<string, string>): Promise<void> {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
  }
}

/** Gives the environment of `paths` a state holding `state` on this computer. */
const writeState = (paths: ProjectPaths, state: object) =>
  writeFiles({ [tfstateFile(paths)]: JSON.stringify(state) });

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

  it.each([
    ["was destroyed", DESTROYED],
    ["is only designed", {}],
  ])("takes the Swarm of a production that %s", async (_, deployment) => {
    const { deps, check } = await world({ prod: 3 });
    const { files } = environmentPaths(deps.paths, "prod");
    await writeArtifact("plan", files.plan, { ...swarmPlan(), deployment });
    expect(await check(facts())).toEqual({ stacks: [], containers: [] });
  });

  it("refuses the Swarm of a destroyed production while its data is kept there, and says how to remove it", async () => {
    const { deps, check } = await world({ prod: 3 });
    const prod = environmentPaths(deps.paths, "prod");
    await writeArtifact("plan", prod.files.plan, { ...swarmPlan(), deployment: DESTROYED });
    const connection = (await readPortainerConnection(prod)) as PortainerConnection;
    const keep = (volumes: string[]) =>
      recordPortainerConnection(prod, { ...connection, created: { stacks: [], volumes } });
    await keep(["opscrew-shop-postgres"]);
    const error = await failure(check(facts()));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain("was destroyed, but its data is still on this Docker Swarm");
    expect(error.message).not.toContain("is set up");
    expect(error.message).toContain("Nothing was changed.");
    expect(error.hint).toContain("`opscrew destroy --env prod --delete-data`");
    expect(error.hint).toContain("a Docker Swarm of their own");
    expect(error.hint).toContain(`\`${AGAIN}\``);
    // `--delete-data` empties the record, and nothing of production is left there.
    await keep([]);
    expect(await check(facts())).toEqual({ stacks: [], containers: [] });
  });

  it("refuses the Swarm of a production whose first run stopped half-way", async () => {
    const { deps, check } = await world({ prod: 3 });
    const prod = environmentPaths(deps.paths, "prod");
    await writeArtifact("plan", prod.files.plan, { ...swarmPlan(), deployment: {} });
    await writeState(prod, HELD);
    expect((await failure(check(facts()))).message).toContain("never run beside production");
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

describe("production beside previews OpsCrew knows of (113, D7, term 6)", () => {
  /** Production asks for environment 3, where `deployment` says how the previews stand. */
  async function beside(deployment: DeployPlan["deployment"]) {
    const { deps, plan } = await world({ prod: 3 });
    const file = deps.paths.files.plan;
    await writeArtifact("plan", file, { ...plan, deployment });
    const check = () =>
      requireNoPreviewsBesideProd(
        environmentPaths(deps.paths, "prod"),
        { url: PORTAINER_URL, environmentId: 3 },
        "opscrew provision",
      );
    return { paths: deps.paths, file, plan, check };
  }

  it("refuses it while they are set up", async () => {
    const { check } = await beside({ lastApplyAt: APPLIED });
    const error = await failure(check());
    expect(error.message).toContain("runs pull requests' previews on this Docker Swarm");
    expect(error.hint).toContain("`opscrew destroy --env preview`");
  });

  it("refuses it when their first run stopped half-way", async () => {
    const { paths, check } = await beside({});
    await writeState(paths, HELD);
    expect((await failure(check())).message).toContain("production never runs beside them");
  });

  it.each([
    ["were destroyed", DESTROYED],
    ["are only designed", {}],
  ])("lets it on the Swarm once they %s", async (_, deployment) => {
    const { paths, check } = await beside(deployment);
    // A run that only plans leaves a token, and a destroy an empty state.
    await writeFiles({ [previewGateTokenFile(paths).file]: "planned" });
    if ("destroyedAt" in deployment) await writeState(paths, HELD);
    await check();
  });

  it("isn't stopped by another environment's invalid plan, unless a gate was set up for it", async () => {
    const { paths, file, plan, check } = await beside({ lastApplyAt: APPLIED });
    await writeFile(file, JSON.stringify({ ...plan, app: { ...plan.app, port: "none" } }));
    await check();

    await writeFiles({ [previewGateTokenFile(paths).file]: "kept" });
    await writeState(paths, HELD);
    const error = await failure(check());
    expect(error.message).toContain("runs pull requests' previews on this Docker Swarm");
    expect(error.hint).toContain("opscrew/environments/preview/plan.yaml, isn't valid now");
  });
});

describe("a gate whose previews were taken out of the plan (113, D7)", () => {
  const GATE_FILE = "opscrew/environments/preview/previews/gate/swarm-stack.yaml";
  interface Left {
    token?: boolean;
    state?: object;
    committed?: boolean;
    deployment?: DeployPlan["deployment"];
    stacks?: string[];
  }

  async function check({ token, state, committed, deployment = {}, stacks }: Left) {
    const { deps } = await world();
    const { paths } = deps;
    if (token === true) await writeFiles({ [previewGateTokenFile(paths).file]: "kept" });
    if (state !== undefined) await writeState(paths, state);
    if (committed === true) await writeFiles({ [join(paths.root, GATE_FILE)]: "services: {}" });
    await requireNoStrandedGate(
      paths,
      { ...environmentPlan("preview"), deployment },
      { ...(stacks === undefined ? {} : { stacks }), again: AGAIN },
    );
  }

  it.each<[string, Left]>([
    ["nothing of one", {}],
    ["only a token, which planning makes", { token: true }],
    ["the empty state of a destroyed one", { token: true, state: EMPTIED }],
    [
      "a destroyed one, by the plan's record",
      { token: true, state: HELD, committed: true, deployment: DESTROYED },
    ],
    ["its file, and this computer's own state without a token", { state: HELD, committed: true }],
    ["another app's gate", { stacks: ["opscrew-other-preview-gate"] }],
  ])("goes on with %s", async (_, left) => {
    await check(left);
  });

  it("stops for its stack, which is still there", async () => {
    const error = await failure(check({ stacks: ["opscrew-shop-preview-preview-gate"] }));
    expect(error.message).toContain("The preview gate of preview is still set up");
    expect(error.hint).not.toContain(GATE_FILE);
  });

  it("stops for what this computer keeps, also when only the tunnel was applied", async () => {
    const error = await failure(check({ token: true, state: HELD }));
    expect(error.message).toContain("The preview gate of preview may still be set up");
    expect(error.hint).toContain(`and run \`${AGAIN}\` again.`);
    expect(error.hint).not.toContain(GATE_FILE);
  });

  it("stops on another computer than the one that set it up, by the file in the repository", async () => {
    const error = await failure(check({ committed: true }));
    expect(error.message).toContain("The preview gate of preview may still be set up");
    expect(error.hint).toContain("on the computer that set it up");
    expect(error.hint).toContain(`If the gate is gone already, delete ${GATE_FILE} instead`);
  });
});
