import { randomBytes } from "node:crypto";
import { OpsCrewError, sha256Hex } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  type FakePortainerOptions,
  type FakeStack,
  type FakeSwarmConfig,
  type FakeSwarmService,
  fakeClock,
} from "./__fixtures__/fake-portainer";
import { world as baseWorld } from "./__fixtures__/scenario";
import { type StackPlan, stackPlanHash } from "./plan";
import {
  type ApplyPreviewGateOptions,
  applyPreviewGate,
  type DesiredPreviewGate,
  inspectPreviewGate,
  planPreviewGate,
  planPreviewGateRemoval,
  removePreviewGate,
  runInPreviewGate,
} from "./preview-gate";
import { valueFingerprints } from "./values";

const KEY = randomBytes(32);
const SWARM_ID = "jpofkc0i9uo9wtx1zesuk649w";
const APP = "shop-preview";
const GATE = `opscrew-${APP}-preview-gate`;
const CLOSE = ["/usr/local/libexec/opscrew-preview-runner", "close"];

const config = (part: string, content: string) => {
  const sha256 = sha256Hex(content);
  return { name: `opscrew-${APP}-gate-${part}-${sha256.slice(0, 12)}`, sha256, content };
};
const FRONT = config("front", "// the front\n");
const RECIPE = config("recipe", "settings.env QVBQPXNob3A=\n");
const COMPOSE = [
  "# OpsCrew-Managed: swarm-preview-gate",
  "services:",
  "  runner:",
  "    image: docker:28-cli",
  "    environment:",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: Compose interpolation, not a JavaScript template.
  "      OPSCREW_PREVIEW_VALUES: ${OPSCREW_PREVIEW_VALUES}",
  "    deploy:",
  "      placement:",
  '        constraints: ["node.role == manager"]',
  "",
].join("\n");
const env = (label = "gate") => ({
  OPSCREW_PREVIEW_VALUES: fakeSecret("generic-password", label),
});

/** Not the node Portainer reaches first; the gate below runs there. */
const OTHER_NODE = "swarm-2";

/** A Portainer that reaches a Swarm through its agent on each of two nodes. */
function world(options: FakePortainerOptions = {}) {
  return baseWorld(
    {
      environments: [
        {
          Id: 3,
          Name: "swarm-previews",
          Type: 2,
          Status: 1,
          swarm: true,
          swarmId: SWARM_ID,
          swarmManager: true,
          nodes: [
            { ID: "fakenode00000000000000001", name: "swarm-1" },
            { ID: "fakenode00000000000000002", name: OTHER_NODE },
          ],
          arch: "x86_64",
          dockerVersion: "29.9.1",
          users: [2],
        },
      ],
      stacks: [],
      volumes: [],
      ...options,
    },
    KEY,
  );
}

const service = (stack: string, name: string, extra: Partial<FakeSwarmService> = {}) => ({
  EndpointId: 3,
  name: `${stack}_${name}`,
  stack,
  ports: [],
  ...extra,
});
const preview = (n: number, app = APP) =>
  service(`opscrew-${app}-pr-${n}`, "app", { labels: { "dev.opscrew.preview": app } });

const stackOf = (name: string, file: string, extra: Partial<FakeStack> = {}): FakeStack => ({
  Id: 60,
  Name: name,
  Type: 1,
  EndpointId: 3,
  Env: [],
  Status: 1,
  DeploymentStatus: [{ Status: 1, Time: 1 }],
  AutoUpdate: null,
  GitConfig: null,
  file,
  ownerId: 1,
  containers: "running",
  ports: [],
  deploys: 1,
  ...extra,
});
const gateConfigs = (app = APP): FakeSwarmConfig[] =>
  [FRONT, RECIPE].map(({ name, content }) => ({
    EndpointId: 3,
    name,
    content,
    labels: { "opscrew.app": app },
  }));

const desired = (
  values: Record<string, string>,
  extra: Partial<DesiredPreviewGate> = {},
): DesiredPreviewGate => ({
  app: APP,
  environmentId: 3,
  compose: COMPOSE,
  configs: [FRONT, RECIPE].map(({ name, sha256 }) => ({ name, sha256 })),
  fingerprints: valueFingerprints(KEY, values),
  others: [],
  ...extra,
});

const options = (
  plan: StackPlan,
  values: Record<string, string>,
  extra: Partial<ApplyPreviewGateOptions> = {},
): ApplyPreviewGateOptions => ({
  approvedHash: stackPlanHash(plan),
  confirmPhrase: APP,
  allowDestroy: true,
  compose: COMPOSE,
  configs: { [FRONT.name]: FRONT.content, [RECIPE.name]: RECIPE.content },
  env: values,
  valueKey: KEY,
  wait: fakeClock(),
  ...extra,
});

const changeOf = (plan: StackPlan) => {
  const [change] = plan.changes;
  if (change === undefined) throw new Error("no change");
  return change;
};
const refusal = async (run: Promise<unknown>): Promise<OpsCrewError> => {
  const error = await run.then(
    () => undefined,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(OpsCrewError);
  return error as OpsCrewError;
};
const changing = (fake: { calls: { method: string; path: string }[] }) =>
  fake.calls.filter(({ method, path }) => method !== "GET" && !path.includes("/exec"));

describe("reading what a preview gate meets", () => {
  it("names every stack, service and Compose project beside the gate and its previews", async () => {
    const { client } = world({
      stacks: [stackOf("stopped", "services: {}\n", { containers: "none", Status: 2 })],
      swarmServices: [
        preview(12),
        service("portainer", "portainer", { image: "portainer/portainer-ce:2.45.2@sha256:1" }),
        service("portainer", "agent", { image: "portainer/agent:2.45.2" }),
        { EndpointId: 3, name: "loose", ports: [] },
      ],
      containers: [
        { EndpointId: 3, project: "shop", running: true, ports: [], image: "shop:1" },
        { EndpointId: 3, running: true, ports: [], image: "watchtower" },
        {
          EndpointId: 3,
          swarm: { stack: "x", service: "x_y" },
          running: true,
          ports: [],
          image: "swarm-task",
        },
      ],
    });
    const facts = await inspectPreviewGate(client(), 3, APP);
    expect(facts.swarmId).toBe(SWARM_ID);
    expect(facts.previews).toEqual([`opscrew-${APP}-pr-12`]);
    expect(facts.others).toEqual([
      { name: "loose", images: [] },
      {
        name: "portainer",
        images: ["portainer/agent:2.45.2", "portainer/portainer-ce:2.45.2@sha256:1"],
      },
      { name: "shop", images: ["shop:1"] },
      { name: "stopped", images: [] },
    ]);
    expect(facts.containers).toEqual({ watchtower: 1 });
  });

  it("takes a stack for a preview only by its name and the app's own label on each service", async () => {
    const { client } = world({
      swarmServices: [
        service(`opscrew-${APP}-pr-1`, "app"),
        service(`opscrew-${APP}-pr-2`, "app", { labels: { "dev.opscrew.preview": "shop" } }),
        preview(3),
        service(`opscrew-${APP}-pr-3`, "added"),
        service(`opscrew-${APP}-pr-4x`, "app", { labels: { "dev.opscrew.preview": APP } }),
        service(`opscrew-${APP}-pr-0`, "app", { labels: { "dev.opscrew.preview": APP } }),
        preview(5),
      ],
    });
    const facts = await inspectPreviewGate(client(), 3, APP);
    expect(facts.previews).toEqual([`opscrew-${APP}-pr-5`]);
    expect(facts.others.map(({ name }) => name)).toEqual(
      ["0", "1", "2", "3", "4x"].map((n) => `opscrew-${APP}-pr-${n}`),
    );
  });
});

describe("the preview gate's plan", () => {
  it("creates a static stack and binds its file, configs, values, Swarm and neighbours", async () => {
    const { client, fake } = world({ swarmServices: [service("portainer", "portainer")] });
    const values = env();
    const facts = await inspectPreviewGate(client(), 3, APP);
    const plan = planPreviewGate(facts, desired(values, { others: ["portainer"] }));
    expect(plan).toMatchObject({
      purpose: "preview-gate",
      app: APP,
      swarmId: SWARM_ID,
      valuesDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(changeOf(plan)).toMatchObject({
      id: "preview-gate-stack",
      state: "change",
      params: {
        action: "create",
        name: GATE,
        composeSha256: sha256Hex(COMPOSE),
        configHashes: [`${FRONT.name}=${FRONT.sha256}`, `${RECIPE.name}=${RECIPE.sha256}`],
        envKeys: ["OPSCREW_PREVIEW_VALUES"],
        otherStacks: ["portainer"],
        confirmPhrase: APP,
        requiresAllowDestroy: true,
      },
    });
    expect(JSON.stringify(plan)).not.toContain(values.OPSCREW_PREVIEW_VALUES);
    expect(changing(fake)).toEqual([]);

    // Another file, config, value, neighbour or Swarm is another plan.
    const hashes = [
      plan,
      planPreviewGate(facts, desired(values, { others: ["portainer"], compose: `${COMPOSE}\n` })),
      planPreviewGate(
        facts,
        desired(values, {
          others: ["portainer"],
          configs: [{ name: FRONT.name, sha256: FRONT.sha256 }],
        }),
      ),
      planPreviewGate(facts, desired(env("other"), { others: ["portainer"] })),
      planPreviewGate(facts, desired(values)),
      planPreviewGate({ ...facts, swarmId: "another" }, desired(values, { others: ["portainer"] })),
    ].map(stackPlanHash);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("finds its own gate in place, and updates it when anything of it changed", async () => {
    const values = env();
    const pairs = Object.entries(values).map(([name, value]) => ({ name, value }));
    const at = async (stack: Partial<FakeStack>, configs = gateConfigs(), file = COMPOSE) => {
      const { client } = world({
        stacks: [stackOf(GATE, file, { Env: pairs, ...stack })],
        swarmConfigs: configs,
      });
      const facts = await inspectPreviewGate(client(), 3, APP);
      return changeOf(planPreviewGate(facts, desired(values)));
    };
    expect(await at({})).toMatchObject({ state: "in-place", params: { stackId: 60 } });
    for (const change of [
      await at({ Env: [{ name: "OPSCREW_PREVIEW_VALUES", value: "another" }] }),
      await at({ Status: 2 }),
      await at({}, gateConfigs().slice(1)),
      await at({}, gateConfigs(), `${COMPOSE}# older\n`),
    ]) {
      expect(change).toMatchObject({ state: "change", params: { action: "update", stackId: 60 } });
    }
  });

  it("never takes over a stack or config that isn't OpsCrew's", async () => {
    const git = {
      URL: "https://github.com/acme/shop",
      ReferenceName: "refs/heads/main",
      ConfigFilePath: "compose.yaml",
      Authentication: null,
    };
    const cases: [FakePortainerOptions, RegExp][] = [
      [{ stacks: [stackOf(GATE, "services: {}\n")] }, /OpsCrew didn't create/],
      [{ stacks: [stackOf(GATE, `services: {}\n${COMPOSE}`)] }, /OpsCrew didn't create/],
      [{ stacks: [stackOf(GATE, COMPOSE, { GitConfig: git })] }, /comes from Git/],
      [{ stacks: [stackOf(GATE, COMPOSE, { AutoUpdate: { Webhook: "x" } })] }, /has a webhook/],
      [{ swarmServices: [service(GATE, "runner")] }, /Portainer didn't create/],
      [{ swarmConfigs: gateConfigs("shop") }, /config named .* OpsCrew didn't create/],
    ];
    for (const [options, reason] of cases) {
      const { client } = world(options);
      const facts = await inspectPreviewGate(client(), 3, APP);
      const change = changeOf(planPreviewGate(facts, desired(env())));
      expect([change.state, change.reason], String(reason)).toEqual([
        "blocked",
        expect.stringMatching(reason),
      ]);
      if (options.swarmConfigs === undefined) {
        const removal = planPreviewGateRemoval(facts, { app: APP, environmentId: 3 });
        expect(changeOf(removal).state, String(reason)).toBe("blocked");
      }
    }
  });

  it("refuses a file that isn't a gate's, or whose configs aren't named by their content", async () => {
    const { client } = world();
    const facts = await inspectPreviewGate(client(), 3, APP);
    const values = env();
    for (const compose of [
      COMPOSE.replace("# OpsCrew-Managed: swarm-preview-gate\n", ""),
      `${COMPOSE}    ports: ["80:80"]\n`,
      `${COMPOSE}    privileged: true\n`,
      COMPOSE.replace("      OPSCREW", "      PORTAINER_API_KEY: x\n      OPSCREW"),
      COMPOSE.replace("node.role == manager", "node.role == worker"),
    ]) {
      expect(() => planPreviewGate(facts, desired(values, { compose })), compose).toThrow(
        /not the stack file of a preview gate/,
      );
    }
    expect(() =>
      planPreviewGate(facts, desired(values, { configs: [{ ...RECIPE, sha256: FRONT.sha256 }] })),
    ).toThrow();
    expect(() =>
      planPreviewGate(facts, desired(values, { configs: [{ name: "x", sha256: FRONT.sha256 }] })),
    ).toThrow();
    expect(() => planPreviewGate(facts, desired({ ...values, OTHER: "x" }))).toThrow(
      /same variables/,
    );
  });
});

describe("applying the preview gate's plan", () => {
  it("creates the configs and the stack, not from Git and without a webhook", async () => {
    const { client, fake } = world();
    const values = env();
    const c = client();
    const plan = planPreviewGate(await inspectPreviewGate(c, 3, APP), desired(values));
    const { applied } = await applyPreviewGate(c, plan, options(plan, values));
    expect(applied).toBe(true);
    expect(fake.state.stacks).toMatchObject([
      {
        Name: GATE,
        Type: 1,
        file: COMPOSE,
        GitConfig: null,
        AutoUpdate: null,
        Env: [{ name: "OPSCREW_PREVIEW_VALUES", value: values.OPSCREW_PREVIEW_VALUES }],
      },
    ]);
    expect(fake.state.swarmConfigs).toMatchObject(gateConfigs());
    // The same again is in place.
    const again = planPreviewGate(await inspectPreviewGate(c, 3, APP), desired(values));
    expect(changeOf(again).state).toBe("in-place");
    expect(await applyPreviewGate(c, again, options(again, values))).toEqual({ applied: false });
  });

  it("updates its stack in place and removes the configs it no longer needs", async () => {
    const old = config("recipe", "an older recipe\n");
    const { client, fake } = world({
      stacks: [stackOf(GATE, `${COMPOSE}# older\n`)],
      swarmConfigs: [
        { EndpointId: 3, name: FRONT.name, content: FRONT.content, labels: { "opscrew.app": APP } },
        { EndpointId: 3, name: old.name, content: old.content, labels: { "opscrew.app": APP } },
        // Another app's, whose name starts alike.
        {
          EndpointId: 3,
          name: `opscrew-${APP}-gate-x-1`,
          content: "",
          labels: { "opscrew.app": `${APP}-gate` },
        },
      ],
    });
    const c = client();
    const values = env();
    const plan = planPreviewGate(await inspectPreviewGate(c, 3, APP), desired(values));
    expect(changeOf(plan).params.staleConfigs).toEqual([old.name]);
    expect(await applyPreviewGate(c, plan, options(plan, values))).toEqual({
      applied: true,
      stackId: 60,
    });
    expect(fake.state.stacks).toMatchObject([{ Id: 60, file: COMPOSE, lastPrune: true }]);
    expect(fake.state.swarmConfigs?.map(({ name }) => name).sort()).toEqual(
      [FRONT.name, RECIPE.name, `opscrew-${APP}-gate-x-1`].sort(),
    );
  });

  it("changes nothing without the whole approval, or with anything that isn't the plan's", async () => {
    const { client, fake } = world();
    const c = client();
    const values = env();
    const plan = planPreviewGate(await inspectPreviewGate(c, 3, APP), desired(values));
    const tampered: StackPlan = {
      ...plan,
      changes: [
        { ...changeOf(plan), params: { ...changeOf(plan).params, confirmPhrase: "easier" } },
      ],
    };
    const cases: [string, StackPlan, Partial<ApplyPreviewGateOptions>][] = [
      ["PLAN_HASH_MISMATCH", plan, { approvedHash: "0".repeat(64) }],
      ["PLAN_HASH_MISMATCH", tampered, { approvedHash: stackPlanHash(plan) }],
      ["DESTROY_NOT_APPROVED", plan, { allowDestroy: false }],
      ["APPROVAL_REFUSED", plan, { confirmPhrase: undefined }],
      ["APPROVAL_REFUSED", plan, { confirmPhrase: "shop" }],
      ["PLAN_HASH_MISMATCH", plan, { compose: `${COMPOSE}\n` }],
      ["PLAN_HASH_MISMATCH", plan, { configs: { [FRONT.name]: FRONT.content } }],
      [
        "PLAN_HASH_MISMATCH",
        plan,
        { configs: { [FRONT.name]: FRONT.content, [RECIPE.name]: "CAP=20\n" } },
      ],
      ["PLAN_HASH_MISMATCH", plan, { env: env("another") }],
      ["INVALID_INPUT", plan, { env: {} }],
      ["INVALID_INPUT", plan, { env: { OPSCREW_PREVIEW_VALUES: "" } }],
      ["INVALID_INPUT", plan, { env: { ...values, PORTAINER_API_KEY: "x" } }],
      ["PLAN_HASH_MISMATCH", plan, { valueKey: randomBytes(32) }],
    ];
    for (const [code, given, extra] of cases) {
      const error = await refusal(applyPreviewGate(c, given, options(plan, values, extra)));
      expect([error.code, Object.keys(extra)]).toEqual([code, Object.keys(extra)]);
      expect(`${error.message} ${error.hint ?? ""}`).not.toContain(values.OPSCREW_PREVIEW_VALUES);
    }
    expect(changing(fake)).toEqual([]);
  });

  it("refuses when a stack came to the Swarm since the plan was made", async () => {
    const { client, fake } = world();
    const c = client();
    const values = env();
    const plan = planPreviewGate(await inspectPreviewGate(c, 3, APP), desired(values));
    fake.state.swarmServices = [service("opscrew-shop", "app")];
    const error = await refusal(applyPreviewGate(c, plan, options(plan, values)));
    expect(error.code).toBe("PHASE_PRECONDITION");
    expect(error.message).toContain('"opscrew-shop" came to this Docker Swarm');
    // Its own previews may come and go.
    fake.state.swarmServices = [preview(7)];
    const [environment] = fake.state.environments;
    if (environment === undefined) throw new Error("no environment");
    environment.swarmId = "another";
    expect((await refusal(applyPreviewGate(c, plan, options(plan, values)))).code).toBe(
      "PLAN_HASH_MISMATCH",
    );
    environment.swarmId = SWARM_ID;
    expect(changing(fake)).toEqual([]);
    expect((await applyPreviewGate(c, plan, options(plan, values))).applied).toBe(true);
  });
});

/** A Portainer with a gate, `running` previews, and a runner that answers `closes` in turn. */
function withGate(running: number[], closes: { exitCode: number; output: string }[] = []) {
  const made = world({
    stacks: [stackOf(GATE, COMPOSE)],
    swarmConfigs: gateConfigs(),
    swarmServices: running.map((n) => preview(n)),
    volumes: [
      { EndpointId: 3, Name: `${GATE}_state`, project: GATE, swarm: true, node: OTHER_NODE },
      { EndpointId: 3, Name: `${GATE}_sites`, project: GATE, swarm: true, node: OTHER_NODE },
      { EndpointId: 3, Name: `${GATE}_mine`, project: "someone-else", swarm: true },
      { EndpointId: 3, Name: "opscrew-shop_db-data", project: "opscrew-shop", swarm: true },
    ],
    containers: [
      {
        EndpointId: 3,
        id: "a1b2c3",
        swarm: { stack: GATE, service: `${GATE}_runner` },
        node: OTHER_NODE,
        running: true,
        ports: [],
        exec: () => {
          const next = closes.shift() ?? { exitCode: 0, output: "" };
          if (next.exitCode === 0) {
            made.fake.state.swarmServices = made.fake.state.swarmServices?.filter(
              ({ labels }) => labels?.["dev.opscrew.preview"] !== APP,
            );
          }
          return next;
        },
      },
    ],
  });
  return made;
}
const removal = (plan: StackPlan, extra: object = {}) => ({
  approvedHash: stackPlanHash(plan),
  confirmPhrase: APP,
  allowDestroy: true,
  close: CLOSE,
  wait: fakeClock(),
  ...extra,
});

describe("removing the preview gate", () => {
  it("closes the gate first, then removes its stack, volumes and configs, and nothing else", async () => {
    const { client, fake } = withGate(
      [12, 13],
      [{ exitCode: 75, output: "12 removed 12\n13 busy 600\n" }],
    );
    fake.state.swarmServices?.push(service(`opscrew-${APP}-pr-14`, "app"));
    const c = client();
    const facts = await inspectPreviewGate(c, 3, APP);
    const plan = planPreviewGateRemoval(facts, { app: APP, environmentId: 3 });
    expect(changeOf(plan).params).toMatchObject({
      action: "remove",
      stackId: 60,
      previews: [`opscrew-${APP}-pr-12`, `opscrew-${APP}-pr-13`],
      volumes: [`${GATE}_sites`, `${GATE}_state`],
      confirmPhrase: APP,
      requiresAllowDestroy: true,
    });
    expect(await removePreviewGate(c, plan, removal(plan))).toEqual({
      removed: true,
      kept: [`opscrew-${APP}-pr-14`],
    });
    expect(fake.execs.map(({ command }) => command)).toEqual([CLOSE, CLOSE]);
    // The stack goes only once the gate said that nothing is left.
    const order = fake.calls.map(({ method, path }) => `${method} ${path}`);
    expect(order.indexOf("DELETE /api/stacks/60")).toBeGreaterThan(
      order.lastIndexOf(`POST /api/endpoints/3/docker/exec/${fake.execs[1]?.id}/start`),
    );
    expect(fake.state.stacks).toEqual([]);
    expect(fake.state.swarmConfigs).toEqual([]);
    expect(fake.state.volumes.map(({ Name }) => Name)).toEqual([
      `${GATE}_mine`,
      "opscrew-shop_db-data",
    ]);
    const after = await inspectPreviewGate(c, 3, APP);
    expect(changeOf(planPreviewGateRemoval(after, { app: APP, environmentId: 3 })).state).toBe(
      "in-place",
    );
  });

  it("needs the whole approval too", async () => {
    const { client, fake } = withGate([12]);
    const c = client();
    const facts = await inspectPreviewGate(c, 3, APP);
    const plan = planPreviewGateRemoval(facts, { app: APP, environmentId: 3 });
    for (const [code, extra] of [
      ["PLAN_HASH_MISMATCH", { approvedHash: "0".repeat(64) }],
      ["DESTROY_NOT_APPROVED", { allowDestroy: false }],
      ["APPROVAL_REFUSED", { confirmPhrase: "shop" }],
    ] as const) {
      expect((await refusal(removePreviewGate(c, plan, removal(plan, extra)))).code).toBe(code);
    }
    expect(fake.execs).toEqual([]);
    expect(changing(fake)).toEqual([]);
  });

  it("keeps the gate while it has previews left, and when it can't remove them", async () => {
    const busy = withGate(
      [12],
      Array.from({ length: 5_000 }, () => ({ exitCode: 75, output: "12 busy 600\n" })),
    );
    const c = busy.client();
    const plan = planPreviewGateRemoval(await inspectPreviewGate(c, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    const late = await refusal(removePreviewGate(c, plan, removal(plan)));
    expect(late.message).toContain("12 busy 600");
    expect(busy.fake.state.stacks).toHaveLength(1);

    const broken = withGate([12], [{ exitCode: 65, output: "The recipe is damaged.\n" }]);
    const d = broken.client();
    const second = planPreviewGateRemoval(await inspectPreviewGate(d, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    expect((await refusal(removePreviewGate(d, second, removal(second)))).message).toContain(
      "exit code 65",
    );
    expect(broken.fake.state.stacks).toHaveLength(1);
  });

  it("looks itself once the gate says it is done, and stops while a preview or its data is left", async () => {
    const data = {
      EndpointId: 3,
      Name: `opscrew-${APP}-pr-12_db-data`,
      project: `opscrew-${APP}-pr-12`,
      swarm: true as const,
      labels: { "dev.opscrew.preview": APP },
    };
    // The gate left the preview's volume, or all of it: as someone else's, say.
    for (const what of ["volume", "stack"]) {
      const { client, fake } = withGate([12]);
      fake.state.volumes.push(data);
      if (what === "stack") {
        const [runner] = fake.state.containers;
        if (runner !== undefined) runner.exec = () => ({ exitCode: 0, output: "refused label\n" });
      }
      const c = client();
      const facts = await inspectPreviewGate(c, 3, APP);
      expect(facts.previewVolumes).toEqual([data.Name]);
      const plan = planPreviewGateRemoval(facts, { app: APP, environmentId: 3 });
      const error = await refusal(removePreviewGate(c, plan, removal(plan)));
      expect(error.message).toContain(data.Name);
      expect(error.message.includes(`opscrew-${APP}-pr-12 and`)).toBe(what === "stack");
      expect(error.hint).toContain(`label=dev.opscrew.preview=${APP}`);
      expect(fake.state.stacks).toHaveLength(1);
      expect(fake.state.swarmConfigs).toHaveLength(2);
    }
    // Someone else's volume under a preview's name is not a preview's.
    const other = withGate([12]);
    other.fake.state.volumes.push({ ...data, labels: { "dev.opscrew.preview": "shop" } });
    const c = other.client();
    const plan = planPreviewGateRemoval(await inspectPreviewGate(c, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    expect((await removePreviewGate(c, plan, removal(plan))).removed).toBe(true);
    // And data that outlived the gate itself is named, not called gone.
    other.fake.state.volumes.push(data);
    expect(
      changeOf(
        planPreviewGateRemoval(await inspectPreviewGate(c, 3, APP), {
          app: APP,
          environmentId: 3,
        }),
      ),
    ).toMatchObject({ state: "blocked", reason: expect.stringContaining(data.Name) });
  });

  it("waits for a gate that is stopped only while previews run", async () => {
    const stopped = withGate([]);
    stopped.fake.state.containers = [];
    const c = stopped.client();
    const plan = planPreviewGateRemoval(await inspectPreviewGate(c, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    expect((await removePreviewGate(c, plan, removal(plan))).removed).toBe(true);

    const left = withGate([12]);
    left.fake.state.containers = [];
    const d = left.client();
    const second = planPreviewGateRemoval(await inspectPreviewGate(d, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    expect((await refusal(removePreviewGate(d, second, removal(second)))).message).toContain(
      "its runner isn't running",
    );
    left.fake.state.stacks = [];
    const gone = planPreviewGateRemoval(await inspectPreviewGate(d, 3, APP), {
      app: APP,
      environmentId: 3,
    });
    expect(changeOf(gone)).toMatchObject({
      state: "blocked",
      reason: expect.stringContaining("opscrew provision"),
    });
    // And the way without it, for when something else runs there now.
    expect(changeOf(gone).reason).toContain(`docker stack rm opscrew-${APP}-pr-12`);
    expect(changeOf(gone).reason).toContain(`--filter label=dev.opscrew.preview=${APP}`);
  });
});

describe("running the gate's helper for the user", () => {
  it("runs it in the half with access to Docker and returns what it said, redacted", async () => {
    const secret = fakeSecret("generic-password", "said");
    const { client } = withGate(
      [],
      [{ exitCode: 0, output: `12 running ${secret}\nlisted 1/2\n` }],
    );
    const c = client();
    c.registerSecret(secret, "SAID");
    const ran = await runInPreviewGate(c, 3, APP, { command: ["helper", APP, "list"] });
    expect(ran?.exitCode).toBe(0);
    expect(ran?.output).toMatch(/^12 running .*\nlisted 1\/2\n$/);
    expect(ran?.output).not.toContain(secret);
    expect(await runInPreviewGate(c, 3, "shop-other", { command: ["x"] })).toBeUndefined();
  });
});
