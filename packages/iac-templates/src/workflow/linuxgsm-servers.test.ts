import { sha256Hex } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { noWebCommandPlan, testContext } from "../__fixtures__/plans";
import { nativePlan } from "./__fixtures__/native-servers";
import { inEnvironment, splitPlan } from "./__fixtures__/plans";
import { deploySecretNamesFor, renderWorkflowFiles } from "./index";

/** `plan` with the Docker game agent on (`gameServer.agent`, Docker runtime) and `recreate`. */
function dockerGame(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    deploy: { ...plan.deploy, strategy: "recreate" },
    gameServer: { agent: { enabled: true, worldDir: "world", allowedActions: ["restart"] } },
  });
}

/** `plan` with the native game agent on. */
function nativeAgent(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    gameServer: {
      ...plan.gameServer,
      agent: { enabled: true, console: "linuxgsm", allowedActions: ["status"] },
    },
  });
}

/** `plan` on Forgejo Actions with its registry. */
function onForgejo(plan: DeployPlan): DeployPlan {
  return DeployPlanSchema.parse({
    ...plan,
    cicd: {
      ...plan.cicd,
      provider: "forgejo-actions",
      registry: "forgejo-registry",
      workflowPath: undefined,
    },
  });
}

/**
 * Every rendered workflow file of `plan`, step files included, and the secrets it reads: each
 * file's text, or with `digests` its SHA-256 alone (a Docker app's workflow, whose text the other
 * suites' snapshots hold).
 */
function rendered(plan: DeployPlan, digests = false): string {
  const files = renderWorkflowFiles(plan, testContext({ sshPort: 2222 }));
  return [
    `secrets: ${deploySecretNamesFor(plan).join(" ")}`,
    ...files.map((file) =>
      digests
        ? `${file.path} sha256:${sha256Hex(file.content)}`
        : `=== ${file.path}\n${file.content}`,
    ),
  ].join("\n");
}

/**
 * Today's layouts (plan.md D8): a native game on one host, with and without services there, a
 * Docker app with extra servers and a Docker game server. Each renders byte for byte as committed.
 */
const NATIVE_TODAY: readonly [string, () => DeployPlan][] = [
  ["a native game on its own server", () => nativePlan("own")],
  ["a native game on Hetzner", () => nativePlan("hetzner")],
  ["a native game with PostgreSQL on the game host", () => nativePlan("own", { postgres: true })],
  [
    "a native game with PostgreSQL and scheduled snapshots on the server's runner",
    () =>
      DeployPlanSchema.parse({
        ...nativePlan("own", { postgres: true }),
        environment: { runner: "server" },
        snapshots: { schedule: { every: "6h", keep: 2 } },
      }),
  ],
  ["a native game with its agent", () => nativeAgent(nativePlan("own"))],
];

const DOCKER_TODAY: readonly [string, () => DeployPlan][] = [
  ["a Docker app with extra servers", () => splitPlan()],
  [
    "a Docker app with extra servers and public SSH closed",
    () => inEnvironment(splitPlan({ publicSsh: false }), { runner: "server" }),
  ],
  [
    "a Docker app with extra servers on the server's runner",
    () => inEnvironment(splitPlan(), { runner: "server" }),
  ],
  ["a Docker app with extra servers on Forgejo", () => onForgejo(splitPlan())],
  ["a Docker game server", () => dockerGame(noWebCommandPlan())],
  ["a Docker game server with extra servers", () => dockerGame(splitPlan())],
];

describe("today's renders stay byte for byte (093 D8)", () => {
  it.each(NATIVE_TODAY)("%s", (_name, plan) => {
    expect(rendered(plan())).toMatchSnapshot();
  });

  it.each(DOCKER_TODAY)("%s", (_name, plan) => {
    expect(rendered(plan(), true)).toMatchSnapshot();
  });
});
