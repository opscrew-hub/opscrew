/**
 * Where an app's resources at its cloud are (issue #540), from the state on this computer: in
 * another region, or another account or project, the cloud says that nothing of the app is there,
 * and a plan would make all of it anew beside what runs.
 */
import path from "node:path";
import { OpsCrewError, readTextIfExists } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import { z } from "zod";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { appliedProject } from "../gcp/project";
import { managedCloudName, provisionCommand } from "./managed-cloud";

/** The region, and AWS's account or Google Cloud's project; each absent where nothing says it. */
export interface ManagedPlace {
  region?: string;
  account?: string;
}

/** Just enough of a state file: its outputs, and each resource's attributes. */
const StateSchema = z.object({
  outputs: z.record(z.string(), z.object({ value: z.unknown() })).default({}),
  resources: z
    .array(
      z.object({
        mode: z.string().optional(),
        provider: z.string().default(""),
        instances: z
          .array(z.object({ attributes: z.record(z.string(), z.unknown()).nullish() }))
          .default([]),
      }),
    )
    .default([]),
});

/** What the outputs, or else one resource's attributes, say of the place; by cloud. */
const PLACES: Partial<
  Record<
    DeployPlan["target"]["provider"],
    {
      outputs: (outputs: Readonly<Record<string, unknown>>) => ManagedPlace;
      attributes: (attributes: Readonly<Record<string, unknown>>) => ManagedPlace;
    }
  >
> = {
  aws: {
    outputs: ({ ecr_repository_url: url }) => {
      const [, account, region] =
        /^(\d{12})\.dkr\.ecr\.([a-z0-9-]+)\./.exec(typeof url === "string" ? url : "") ?? [];
      return { ...(region ? { region } : {}), ...(account ? { account } : {}) };
    },
    attributes: ({ arn }) => {
      const [, region, account] =
        /^arn:[\w-]+:[\w-]+:([a-z0-9-]+):(\d{12}):/.exec(typeof arn === "string" ? arn : "") ?? [];
      return region && account ? { region, account } : {};
    },
  },
  gcp: {
    outputs: (outputs) => {
      const { artifact_registry_repository: url } = outputs;
      const region = /^([a-z0-9-]+)-docker\.pkg\.dev\//.exec(typeof url === "string" ? url : "");
      const account = appliedProject(outputs);
      return { ...(region?.[1] ? { region: region[1] } : {}), ...(account ? { account } : {}) };
    },
    attributes: ({ region, project }) => ({
      ...(typeof region === "string" && region !== "" ? { region } : {}),
      ...(typeof project === "string" && project !== "" ? { account: project } : {}),
    }),
  },
};

/**
 * Where the resources of `plan`'s state are; empty without a state, or for one that can't be read
 * here. `outputs` are the engine's, for a state only it can open.
 */
export async function managedPlace(
  paths: Pick<PhaseDeps["paths"], "root">,
  plan: Pick<DeployPlan, "infra" | "target">,
  outputs?: Readonly<Record<string, unknown>>,
): Promise<ManagedPlace> {
  const says = PLACES[plan.target.provider];
  if (says === undefined) return {};
  const text = await readTextIfExists(path.join(paths.root, plan.infra.dir, "terraform.tfstate"));
  let json: unknown;
  try {
    json = JSON.parse(text ?? "{}");
  } catch {
    json = {};
  }
  const state = StateSchema.safeParse(json).data ?? { outputs: {}, resources: [] };
  const known = Object.entries(state.outputs).map(([name, { value }]) => [name, value]);
  const found = [
    // A resource of the provider's alias is in us-east-1, whatever the app's region is.
    ...state.resources
      .filter(({ mode, provider }) => mode === "managed" && !/\]\.\w+$/.test(provider))
      .flatMap(({ instances }) => instances.map((one) => says.attributes(one.attributes ?? {})))
      .reverse(),
    says.outputs({ ...Object.fromEntries(known), ...outputs }),
  ];
  return Object.assign({}, ...found);
}

/** What another place means, wherever it is said. */
export const NO_MOVE = {
  region: "Moving a deployed app to another region isn't possible yet",
  account: "Moving a deployed app to another account or project isn't possible yet",
} as const;

/**
 * Stops a command whose app is in one place while its plan, or this terminal, names another.
 * `back` is how to get to the old one again.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export function refuseOtherPlace(
  deps: Pick<PhaseDeps, "paths">,
  plan: Pick<DeployPlan, "app" | "target">,
  other: { kind: keyof ManagedPlace; runs: string; now: string; names: string; back?: string },
): never {
  const { kind, runs, now, names, back } = other;
  const cloud = managedCloudName(plan.target.provider) ?? plan.target.provider;
  const what = kind === "region" ? "region" : cloud === "AWS" ? "account" : "project";
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${plan.app.name} (${deps.paths.environment}) runs in the ${cloud} ${what} ${runs}, and ${names} ${now}. There OpsCrew would find nothing of the app and make all of it anew, its database empty. Nothing was changed.`,
    {
      hint: `${back === undefined ? "" : `${back} `}${NO_MOVE[kind]}. To start anew in ${now}, copy the app's data out yourself and run \`opscrew destroy\` while the plan still names ${runs}, then \`opscrew design\`.`,
    },
  );
}

/**
 * Stops provision when the plan or the credentials name another place than the app's.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireSamePlace(
  deps: Pick<PhaseDeps, "paths" | "env">,
  plan: DeployPlan,
  place: ManagedPlace,
  now: ManagedPlace,
): Promise<void> {
  const { root, environment, app } = deps.paths;
  const again = `then run \`${await provisionCommand(deps)}\` again.`;
  const design = `opscrew design${await commandFlags(root, environment, app)}`;
  if (place.region !== undefined && now.region !== undefined && place.region !== now.region) {
    refuseOtherPlace(deps, plan, {
      kind: "region",
      runs: place.region,
      now: now.region,
      names: "opscrew/plan.yaml names",
      back: `Put the old one back with \`${design} --set region=${place.region}\`, ${again}`,
    });
  }
  const { account } = place;
  if (account === undefined || now.account === undefined || account === now.account) return;
  const project = plan.target.provider === "gcp";
  const set = project && deps.env.TF_VAR_project_id === now.account;
  refuseOtherPlace(deps, plan, {
    kind: "account",
    runs: account,
    now: now.account,
    names: !project
      ? "the credentials in this terminal belong to"
      : set
        ? "TF_VAR_project_id in this terminal names"
        : "opscrew/plan.yaml names",
    back: !project
      ? `Sign in to ${account} in this terminal, ${again}`
      : set
        ? `Unset TF_VAR_project_id, ${again}`
        : `Put the old one back with \`${design} --set pins.projectId=${account}\`, ${again}`,
  });
}
