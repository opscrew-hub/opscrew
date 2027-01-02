/**
 * The names `services[].variables` maps (feature 071, #803): the mapping owns its name, so a
 * variable detection found is the service's. What gives one name two values stops design, at its
 * options already, and a value of the user's that a mapping replaces is said.
 */
import { isRecord, OpsCrewError, type ProjectPaths, readTextIfExists } from "@opscrew/core";
import {
  type DeclaredApp,
  type DeployPlan,
  mappedServiceVariables,
  type PlanService,
  type ProjectFacts,
  type ServiceVariableField,
  serviceVariableEntries,
} from "@opscrew/plan-schema";
import { LineCounter, parse, parseDocument } from "yaml";
import { z } from "zod";
import { declaredFile, declaredServiceName } from "../declared";
import { planFile } from "../runners/words";
import { FRAMEWORK_ENV } from "../shared/app-env";

/** What {@link requireOneValueEach} reads of the design. */
interface MappedNamesInput {
  services: readonly PlanService[];
  cron: DeployPlan["processes"]["cron"];
  facts: ProjectFacts;
  declared: DeclaredApp | undefined;
  /** The plan whose edits design keeps: a mapping the declared file lacks is from there. */
  previous: DeployPlan | undefined;
}

/** The names OpsCrew generates a value for itself, each with what it is for. */
function generatedFor({
  facts,
  cron,
  declared,
  previous,
}: Omit<MappedNamesInput, "services">): Map<string, string> {
  const names = new Map<string, string>();
  for (const { name: framework } of facts.frameworks) {
    for (const name of Object.keys(FRAMEWORK_ENV[framework]?.generated ?? {})) {
      names.set(name, `a secret the app's framework (${framework}) needs`);
    }
  }
  if (cron.some((job) => job.enabled && job.route !== undefined)) {
    names.set("CRON_SECRET", "the secret the cron jobs on the app's routes send");
  }
  const agent = declared?.game?.agent;
  const rcon =
    declared?.game?.rcon ??
    (agent !== undefined && "rcon" in agent ? agent.rcon : undefined) ??
    previous?.gameServer?.agent?.rcon;
  if (rcon !== undefined) names.set(rcon.passwordVar, "the password of the game's RCON");
  return names;
}

/** Says where a path of the declared file is: its line, when the file can be read. */
async function declaredLines(
  paths: ProjectPaths,
): Promise<(path: readonly (string | number)[]) => string> {
  const text = await readTextIfExists(paths.files.declared).catch(() => undefined);
  const counter = new LineCounter();
  const doc = parseDocument(text ?? "", { lineCounter: counter });
  return (path) => {
    const node = doc.getIn(path, true) as { range?: readonly number[] | null } | undefined;
    const at = node?.range?.[0];
    return at === undefined ? "" : ` (line ${counter.linePos(at).line})`;
  };
}

/**
 * Stops design when a name a service's `variables` maps would get a second value: another
 * service's, the user's own (`app.env` of the declared file) or one OpsCrew generates. The message
 * names each place, with its line in the declared file.
 * @throws OpsCrewError `INVALID_INPUT`.
 */
export async function requireOneValueEach(
  paths: ProjectPaths,
  input: MappedNamesInput,
): Promise<void> {
  const { services, declared, previous } = input;
  if (services.every(({ variables }) => variables === undefined)) return;
  const mapped = mappedServiceVariables(services);
  const file = declaredFile(paths.app);
  const env = declared?.app?.env ?? [];
  const generated = generatedFor(input);
  const clashes: { name: string; field: ServiceVariableField; service: string; with: string }[] =
    [];
  const hints = new Set<string>();
  const line = await declaredLines(paths);
  /** Where the mapping is written: the declared file, else the plan design keeps it from. */
  const place = (service: string, field: ServiceVariableField, name: string) => {
    const i = (declared?.services ?? []).findIndex(
      (one) => one.variables?.[field] === name && declaredServiceName(one) === service,
    );
    const where = `services.${service}.variables.${field}`;
    if (i >= 0) return `${where} in ${file}${line(["services", i, "variables", field])}`;
    return `${where} in ${previous === undefined ? "the plan" : planFile(previous)}`;
  };
  const first = new Map<string, { service: string; field: ServiceVariableField }>();
  for (const service of services.filter(({ enabled }) => enabled)) {
    for (const [field, name] of serviceVariableEntries(service)) {
      const other = first.get(name);
      if (other === undefined) {
        first.set(name, { service: service.name, field });
        continue;
      }
      clashes.push({
        name,
        field,
        service: service.name,
        with: place(other.service, other.field, name),
      });
      hints.add(`Give ${name} to one service and the other another variable name.`);
    }
  }
  for (const [name, { service, field }] of mapped) {
    const i = env.findIndex((variable) => variable.name === name);
    const reason = generated.get(name);
    if (reason !== undefined) {
      clashes.push({ name, field, service, with: `OpsCrew, which generates it: ${reason}` });
      hints.add(`Give ${field} of ${service} another variable name than ${name}.`);
    } else if (i >= 0) {
      const at = `app.env in ${file}${line(["app", "env", i])}`;
      clashes.push({ name, field, service, with: `${at}, which lists it as a value you give` });
      hints.add(
        `Remove ${name} from app.env in ${file}: OpsCrew fills it from ${service}. To give the value yourself, take ${field} out of ${service}'s variables instead.`,
      );
    }
  }
  if (clashes.length === 0) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    [
      `A variable has one value, but ${clashes.length === 1 ? "this one gets it" : "these get theirs"} from two places:`,
      ...clashes.map(
        (clash) =>
          `  - ${clash.name}: from ${place(clash.service, clash.field, clash.name)}, and from ${clash.with}`,
      ),
      "plan.yaml was not changed.",
    ].join("\n"),
    { hint: `${[...hints].join(" ")} Then run \`opscrew design\` again.` },
  );
}

/** The parts of a plan that come from what the user declared or edited, not from design alone. */
const USERS_PARTS: ReadonlySet<PropertyKey> = new Set(["processes", "services", "storage"]);

/**
 * `design`'s plan, or the plain error for workers, cron jobs, services and folders that don't fit
 * in one plan (two of one name), which the declared file or plan.yaml brings. Any other invalid
 * plan is a bug and stays one.
 */
export function plannedParts(design: () => DeployPlan, app: string | undefined): DeployPlan {
  try {
    return design();
  } catch (error) {
    if (!(error instanceof z.ZodError)) throw error;
    if (!error.issues.every(({ path }) => USERS_PARTS.has(path[0] ?? ""))) throw error;
    throw new OpsCrewError(
      "INVALID_INPUT",
      [
        "The app's workers, cron jobs, services and folders don't fit in one plan:",
        ...error.issues.map(({ path, message }) => `  - ${path.map(String).join(".")}: ${message}`),
        "plan.yaml was not changed.",
      ].join("\n"),
      {
        hint: `Change them in ${declaredFile(app)}, or in plan.yaml for what you set there, then run \`opscrew design\` again.`,
        cause: error,
      },
    );
  }
}

/**
 * The names `plan.yaml` at `file` has as the user's own (`source: user`), as it is written: read
 * as a plan, one a service's `variables` maps is the service's already.
 */
export async function usersOwnNames(file: string): Promise<string[]> {
  const text = await readTextIfExists(file).catch(() => undefined);
  let raw: unknown;
  try {
    raw = parse(text ?? "");
  } catch {
    return [];
  }
  const env = isRecord(raw) && isRecord(raw.app) ? raw.app.env : undefined;
  if (!Array.isArray(env)) return [];
  return env.flatMap((one: unknown) =>
    isRecord(one) && one.source === "user" && typeof one.name === "string" ? [one.name] : [],
  );
}

/**
 * One line for each of `names`, which were the user's, that a service of `plan` fills now: what
 * happens to the value they gave it.
 */
export function replacedValueLines(
  names: readonly string[],
  plan: Pick<DeployPlan, "services">,
): string[] {
  const mapped = mappedServiceVariables(plan.services);
  return names.flatMap((name) => {
    const by = mapped.get(name);
    if (by === undefined) return [];
    return [
      `${name} now comes from the service ${by.service} (its variables.${by.field}), not from you: a value you gave it before is no longer used, and the next provision replaces it in the app's settings. To keep your own, take ${by.field} out of ${by.service}'s variables.`,
    ];
  });
}
