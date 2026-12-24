/**
 * What the user chose with `opscrew design --set` on a managed cloud, given again by each later
 * design (issue #540): without it, a design run for another reason would move a deployed app out of
 * the user's network or region, and the next provision would make its database anew. The plan keeps
 * the choices as `target.pins` and `target.choices`.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError } from "@opscrew/core";
import {
  type AwsTarget,
  type AzureTarget,
  type DeployPlan,
  type GcpTarget,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { managedDeployed } from "../shared/managed-cloud";

type CloudTarget = AwsTarget | AzureTarget | GcpTarget;
type ApplyOverrides = NonNullable<ManagedCloudProviderDefinition["applyOverrides"]>;

/** Edge settings that the plans of 0.2.17 and earlier have only among the edge's own. */
const EDGE_CHOICES = ["httpsListener", "route53Zone"] as const;

/** What a `--set` flag sets, whichever way it is written. */
function pathOf(flag: string): string {
  const path = (flag.split("=", 1)[0] ?? "").trim().replace(/^([^.]+)\.config\./, "$1.");
  return path === "compute.service" ? "compute" : path;
}

const chosenIn = (flag: string) => flag.slice(flag.indexOf("=") + 1).trim();

/** The flags that give a design of `earlier` its choices again. */
function choicesOf(earlier: CloudTarget): string[] {
  const listed = earlier.choices ?? [];
  const edge = earlier.components.edge?.config ?? {};
  return [
    ...Object.entries(earlier.pins).flatMap(([name, value]) =>
      value === undefined ? [] : [`pins.${name}=${value}`],
    ),
    ...listed,
    ...EDGE_CHOICES.filter((name) => edge[name] !== undefined && edge[name] !== false)
      .map((name) => `edge.${name}=${edge[name]}`)
      .filter((flag) => !listed.some((one) => pathOf(one) === pathOf(flag))),
  ];
}

export interface CloudChoices {
  /** What `plugin.applyOverrides` made of the target; absent when nothing was chosen. */
  readonly overridden?: ReturnType<ApplyOverrides>;
  /** The target's `choices`, when there are any. */
  readonly choices: { readonly choices?: string[] };
  /** What the design says of the choices it kept. */
  readonly lines: readonly string[];
}

/**
 * Applies this design's `setFlags` to `target`, after the choices of the earlier plan they don't
 * change. A deployed app also stays in its region until `--set region=<region>` moves it.
 * @throws OpsCrewError `INVALID_INPUT` when a kept choice no longer fits, naming where it is.
 */
export async function applyCloudChoices(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    readonly previous: DeployPlan | undefined;
    readonly target: CloudTarget;
    readonly setFlags: readonly string[];
    readonly applyOverrides: (
      input: Pick<Parameters<ApplyOverrides>[0], "target" | "setFlags">,
    ) => ReturnType<ApplyOverrides>;
  },
): Promise<CloudChoices> {
  const { previous, target, setFlags } = input;
  const earlier =
    previous !== undefined &&
    isManagedCloudTarget(previous.target) &&
    previous.target.provider === target.provider
      ? previous.target
      : undefined;
  const given = new Set(setFlags.map(pathOf));
  if (given.has("region")) given.add("pins.region");
  // Another service for a component: what was chosen for the old one says nothing about it.
  const switched = new Set(
    setFlags.flatMap((flag) => {
      const path = pathOf(flag);
      if (path === "compute") return chosenIn(flag) === earlier?.compute ? [] : ["compute"];
      const [component = "", field] = path.split(".");
      const service = earlier?.components[component]?.service;
      return field === "service" && chosenIn(flag) !== service ? [component] : [];
    }),
  );
  // Another option names its own compute, which is a new choice too.
  if (earlier !== undefined && earlier.preset !== target.preset) {
    given.add("compute");
    switched.add("compute");
  }
  const stands = (flag: string) => {
    const path = pathOf(flag);
    const [head = "", field] = path.split(".");
    if (given.has(path) || (field !== undefined && switched.has(head))) return false;
    // A component the app no longer has takes its settings with it.
    return (
      field === undefined ||
      ["pins", "guardrails", "observability"].includes(head) ||
      target.components[head] !== undefined
    );
  };
  const kept = earlier === undefined ? [] : choicesOf(earlier).filter(stands);
  const lines: string[] = [];
  if (kept.length > 0) {
    lines.push(
      `Kept from the earlier design: ${listText(kept)}. Give another value with --set, or remove one from target.pins or target.choices in opscrew/plan.yaml.`,
    );
  }
  if (
    earlier !== undefined &&
    previous !== undefined &&
    earlier.region !== target.region &&
    ![...given, ...kept.map(pathOf)].includes("region") &&
    (await managedDeployed(deps.paths, previous))
  ) {
    kept.unshift(`region=${earlier.region}`);
    lines.push(
      `The app stays in ${earlier.region}, where its network and data are. \`--set region=${target.region}\` moves it: everything is made anew there, and its data isn't copied.`,
    );
  }
  const flags = [...kept, ...setFlags];
  // The design's option says the preset.
  const choices = flags.filter((flag) => !/^(pins\.|preset$)/.test(pathOf(flag)));
  const result = { choices: choices.length === 0 ? {} : { choices }, lines };
  if (flags.length === 0) return result;
  try {
    return { ...result, overridden: input.applyOverrides({ target, setFlags: flags }) };
  } catch (error) {
    if (kept.length === 0) throw error;
    const own = isUserFacingError(error) && error.hint !== undefined ? `${error.hint} ` : "";
    throw new OpsCrewError("INVALID_INPUT", errorText(error), {
      hint: `${own}The earlier design's choices still count: ${listText(kept)}. Give another value with --set, or remove one from target.pins or target.choices in opscrew/plan.yaml, then run opscrew design again.`,
      cause: error,
    });
  }
}
