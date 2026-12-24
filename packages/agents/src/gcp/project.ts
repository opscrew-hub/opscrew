/** The Google Cloud project of an environment's own resources, which every command on them reads. */
import path from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { errorText, listText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { chooseEngine } from "../shared/engine";
import { readOwnId } from "../shared/managed-address";
import { provisionCommand } from "../shared/managed-cloud";

/** The output that names the project: `<region>-docker.pkg.dev/<project>/<repository>`. */
const PROJECT_OUTPUT = "artifact_registry_repository";

/** The project in {@link PROJECT_OUTPUT}'s text; an old project's id has a domain before it. */
function projectOf(repository: string): string | undefined {
  return repository.match(/^[a-z0-9-]+-docker\.pkg\.dev\/(.+)\/[^/]+$/)?.[1]?.replaceAll("/", ":");
}

/** `deps` with `project` as `GOOGLE_CLOUD_PROJECT`; as they are without one. */
export function inProject(deps: PhaseDeps, project: string | undefined): PhaseDeps {
  if (project === undefined) return deps;
  return { ...deps, env: { ...deps.env, GOOGLE_CLOUD_PROJECT: project } };
}

/**
 * `deps` with the project the environment's resources are in as `GOOGLE_CLOUD_PROJECT`, read from
 * its infrastructure's outputs; the plan's when they don't name one, else the terminal's own.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a `change` whose outputs don't name the project.
 */
export async function withOwnProject(
  deps: PhaseDeps,
  plan: DeployPlan,
  engine?: IacEngine,
  change = false,
): Promise<PhaseDeps> {
  const project = await readOwnId(deps, plan, {
    output: PROJECT_OUTPUT,
    pick: projectOf,
    variable: deps.env.GOOGLE_CLOUD_PROJECT ? "GOOGLE_CLOUD_PROJECT" : "GCP_PROJECT_ID",
    what: "Google Cloud project",
    planned: plan.target.provider === "gcp" ? plan.target.pins.projectId : undefined,
    change,
    engine,
  });
  return inProject(deps, project);
}

/**
 * The project OpenTofu's plan is for: its `project_id` variable, which `TF_VAR_project_id` may set,
 * else the design's.
 */
export function plannedProject(plan: DeployPlan, planJson: unknown): string | undefined {
  const given = (planJson as { variables?: { project_id?: { value?: unknown } } } | undefined)
    ?.variables?.project_id?.value;
  if (typeof given === "string" && given !== "") return given;
  return plan.target.provider === "gcp" ? plan.target.pins.projectId : undefined;
}

/** What the infrastructure files name while neither the design nor the user gave a project. */
const NO_PROJECT = "replace-with-gcp-project-id";

/**
 * Stops a plan that is for no real project: `GOOGLE_CLOUD_PROJECT` reaches only OpsCrew's own calls.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireProject(
  deps: Pick<PhaseDeps, "paths">,
  plan: DeployPlan,
  planJson: unknown,
): Promise<void> {
  if (plannedProject(plan, planJson) !== NO_PROJECT) return;
  const { root, environment, app } = deps.paths;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The plan names no Google Cloud project for ${environment} of ${plan.app.name}. Nothing was changed.`,
    {
      hint: `Run \`opscrew design${await commandFlags(root, environment, app)} --set pins.projectId=<project id>\`, then \`${await provisionCommand(deps)}\` again.`,
    },
  );
}

/** The project an apply's outputs name. */
export function appliedProject(outputs: Record<string, unknown>): string | undefined {
  const repository = outputs[PROJECT_OUTPUT];
  return typeof repository === "string" ? projectOf(repository) : undefined;
}

/** The id of one of the app's secrets, as the rendered files name it. */
export function gcpSecretId(appName: string, environment: string, name: string): string {
  return `opscrew_${appName}_${environment}_${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
}

/** What an earlier OpsCrew made in the app's project and this one lets go of, by address. */
const EARLIER_SECRET = /^google_secret_manager_secret\.app\["(.+)"\]$/;
const EARLIER_CACHE = "google_memorystore_instance.app";

/**
 * What the next apply takes out of the state and leaves in the project: for its approval, and for
 * after it. Nothing without any.
 */
export function earlierResources(held: readonly string[]): { before: string; after: string[] } {
  const secrets = held.flatMap((address) => EARLIER_SECRET.exec(address)?.[1] ?? []).sort();
  const cache = held.includes(EARLIER_CACHE);
  const one = secrets.length === 1;
  const parts = [
    ...(secrets.length === 0 ? [] : [`the secret${one ? "" : "s"} ${listText(secrets)}`]),
    ...(cache ? ["the app's old Memorystore cache"] : []),
  ];
  return {
    before:
      parts.length === 0
        ? ""
        : ` Of what is to delete, ${parts.join(" and ")}, which an earlier OpsCrew made, only ${parts.length === 1 && (cache || one) ? "leaves" : "leave"} OpsCrew's state: nothing of it is deleted in Google Cloud.`,
    after: [
      ...(secrets.length === 0
        ? []
        : [
            `The app's secrets have its name and environment in their names now, and the running app reads the old ${one ? "one" : "ones"} (${listText(secrets)}) until its next deploy. After it, delete ${one ? "it" : "them"} in Secret Manager, unless another app in the project reads ${one ? "it" : "them"}.`,
          ]),
      ...(cache
        ? [
            "The app has a new cache, which any Redis client can use. The old one, whose name starts with valkey-, stays in your project and still costs: after the next deploy, delete it in the Google Cloud console (Memorystore). `opscrew destroy` can't delete the app's network while it is there.",
          ]
        : []),
    ],
  };
}

/**
 * Stops a change of the secrets `names` unless this environment's own state holds each of them:
 * before its first provision, one of that name would be another app's.
 * @throws OpsCrewError `PHASE_PRECONDITION`; nothing changed.
 */
export async function requireOwnSecrets(
  deps: PhaseDeps,
  plan: DeployPlan,
  names: readonly string[],
  engine?: IacEngine,
): Promise<void> {
  const { root, environment } = deps.paths;
  let held: readonly string[];
  try {
    const reader = engine ?? (await chooseEngine(deps, plan.infra.engine));
    const state = path.resolve(root, plan.infra.dir, "terraform.tfstate");
    held = await reader.stateResources(state, { env: deps.env });
  } catch (error) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      deps.redactor.redact(
        `OpsCrew could not check which secrets ${environment}'s infrastructure holds: ${errorText(error).replace(/\.$/, "")}. Nothing was changed.`,
      ),
      {
        hint: "Install OpenTofu or Terraform on this computer if it isn't here, then run the command again.",
      },
    );
  }
  const others = names.filter(
    (name) => !held.includes(`google_secret_manager_secret.env["${name}"]`),
  );
  if (others.length === 0) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `${environment}'s infrastructure has no secret for ${listText(others)} yet. Nothing was changed.`,
    {
      hint: `Run \`${await provisionCommand(deps)}\` first: it makes ${others.length === 1 ? "it" : "them"} and writes ${others.length === 1 ? "its value" : "their values"}.`,
    },
  );
}
