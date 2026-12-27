/**
 * What the user chose with `opscrew design --set` on a managed cloud, given again by each later
 * design (issue #540): without it, a design run for another reason would move a deployed app out of
 * the user's network or region, and the next provision would make its database anew. The plan keeps
 * the choices as `target.pins` and `target.choices`.
 */
import type { ManagedCloudProviderDefinition } from "@opscrew/contracts";
import { errorText, isUserFacingError, listText, OpsCrewError, orText } from "@opscrew/core";
import {
  type AwsTarget,
  type AzureTarget,
  type DeployPlan,
  type GcpTarget,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";
import { cloudFacts } from "../clouds/facts";
import type { PhaseDeps } from "../context";
import { DISK_FIELDS, deployedComputes, requireDeployedDisk } from "../shared/cloud-data";
import { managedDeployed } from "../shared/managed-cloud";
import {
  type ManagedPlace,
  managedPlace,
  noMoveText,
  refuseOtherPlace,
  samePlace,
} from "../shared/managed-place";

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

/** Settings that say what the design found in the app, or what the database has, and no choice. */
const NEVER_KEPT = [
  ...["workerTasks", "workerMemoryMb", "scheduledJobs", "jobCpuSeconds", "jobGbSeconds"],
  ...["maxmemoryPolicy", "requireTls"],
];

/** `component`'s settings in `target` as flags, but those `left` names. */
function settingsOf(target: CloudTarget, component: string, left: (path: string) => boolean) {
  return Object.entries(target.components[component]?.config ?? {}).flatMap(([name, value]) => {
    const path = `${component}.${name}`;
    return NEVER_KEPT.includes(name) || value === "" || left(path) ? [] : [`${path}=${value}`];
  });
}

/**
 * What `earlier`, a plan of 0.2.17 or before, says of sizes otherwise than this design: it lists no
 * choices, so they may be the user's.
 */
function unlistedChoices(
  earlier: CloudTarget,
  target: CloudTarget,
  left: (path: string) => boolean,
) {
  return ["compute", "database", "cache"].flatMap((component) => {
    const now = target.components[component];
    if (now === undefined || now.service !== earlier.components[component]?.service) return [];
    return settingsOf(earlier, component, (path) => {
      const name = path.slice(component.length + 1);
      return left(path) || !Object.hasOwn(now.config, name);
    }).filter((flag) => chosenIn(flag) !== String(now.config[pathOf(flag).split(".")[1] ?? ""]));
  });
}

/**
 * `target` without what the compute of a deployed app may not reach: a cache and a database that the
 * app has none of at the cloud yet.
 */
function withoutUnreached(target: CloudTarget, deployed: CloudTarget | undefined) {
  const { cache, database, ...others } = target.components;
  const keepsDatabase = database !== undefined && deployed?.components.database !== undefined;
  const keepsCache =
    cache !== undefined &&
    deployed?.components.cache !== undefined &&
    cloudFacts(deployed.provider).keepsUnusedCache;
  const left = [
    ...(cache === undefined || keepsCache ? [] : ["cache"]),
    ...(database === undefined || keepsDatabase ? [] : ["database"]),
  ];
  if (left.length === 0) return undefined;
  const components = {
    ...others,
    ...(keepsCache ? { cache } : {}),
    ...(keepsDatabase ? { database } : {}),
  };
  return { left: orText(left), target: { ...target, components } as CloudTarget };
}

/** What moving a deployed app to another compute does. */
const DELETES =
  "once you approve that plan, it deletes the service that runs now, with its address";

/** The computes that are a server, with a disk the app writes to. */
const SERVERS: readonly string[] = ["ec2-compose", "compute-engine", "vm-compose"];

/**
 * `target` with the guardrails the user took off in the earlier plan on its cloud, and the reasons:
 * otherwise a database opened to the internet, say, closes at a later design. A `--set` still puts
 * one back.
 */
export function withKeptGuardrails<T extends CloudTarget>(
  target: T,
  previous: Pick<DeployPlan, "target"> | undefined,
): T {
  if (previous?.target.provider !== target.provider) return target;
  const { guardrails, exceptions } = previous.target as T;
  return { ...target, guardrails, exceptions };
}

export interface CloudChoices {
  /** What `plugin.applyOverrides` made of the target; absent when nothing was chosen. */
  readonly overridden?: ReturnType<ApplyOverrides>;
  /** The target's `choices`: also an empty list, which a plan before 0.2.18 doesn't have. */
  readonly choices: { readonly choices: string[] };
  /** The earlier plan's target on this cloud, while an app runs there. */
  readonly deployed?: CloudTarget;
  /** What the design says of the choices it kept. */
  readonly lines: readonly string[];
}

/**
 * Applies this design's `setFlags` to `target`, after the choices of the earlier plan they don't
 * change. A deployed app also stays in its region, and its account or project, and on its compute
 * until `--set compute=<compute>` or another preset moves it.
 * @throws OpsCrewError `INVALID_INPUT` when a kept choice no longer fits, naming where it is, and
 * `PHASE_PRECONDITION` for another region, project or database disk of a deployed app.
 */
export async function applyCloudChoices(
  deps: Pick<PhaseDeps, "paths">,
  input: {
    readonly previous: DeployPlan | undefined;
    readonly target: CloudTarget;
    readonly setFlags: readonly string[];
    /** The user chose this design's preset; false when OpsCrew picked it. */
    readonly presetGiven: boolean;
    /**
     * The caller runs {@link requireDeployedDisk} itself, once it knows whether its design makes the
     * database anew: the size asked for then counts.
     */
    readonly checksDisk?: true;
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
  const deployed =
    earlier !== undefined && previous !== undefined && (await managedDeployed(deps.paths, previous))
      ? earlier
      : undefined;
  // By the state, whatever the plan says since: an earlier design changed it for a deployed app.
  const place: ManagedPlace =
    deployed === undefined || previous === undefined
      ? {}
      : { region: deployed.region, ...(await managedPlace(deps.paths, previous)) };
  const fixed = [
    { kind: "region", paths: ["region", "pins.region"], runs: place.region },
    { kind: "account", paths: ["pins.projectId"], runs: place.account },
  ] as const;
  const elsewhere = (flag: string) =>
    fixed.find(
      ({ kind, paths, runs }) =>
        runs !== undefined &&
        (paths as readonly string[]).includes(pathOf(flag)) &&
        samePlace(target.provider, kind, chosenIn(flag), runs) === false,
    );
  for (const flag of setFlags) {
    const other = elsewhere(flag);
    if (other?.runs === undefined || previous === undefined) continue;
    refuseOtherPlace(deps, previous, {
      kind: other.kind,
      runs: other.runs,
      now: chosenIn(flag),
      names: "`--set` names",
      makes: true,
    });
  }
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
  const chosen = (path: string) => {
    const flag = setFlags.findLast((one) => pathOf(one) === path);
    return flag === undefined ? undefined : chosenIn(flag);
  };
  const [gb] = DISK_FIELDS.flatMap((field) => chosen(`database.${field}`) ?? []);
  if (
    gb !== undefined &&
    input.checksDisk !== true &&
    deployed !== undefined &&
    previous !== undefined
  ) {
    const service = chosen("database.service") ?? deployed.components.database?.service;
    await requireDeployedDisk(deps, previous, { gb, service });
  }
  // Another option names its own compute, which is a new choice too; not one OpsCrew picked for an
  // app that already runs.
  const otherPreset = earlier !== undefined && earlier.preset !== target.preset;
  if (otherPreset && (input.presetGiven || deployed === undefined)) {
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
  const all = earlier === undefined ? [] : choicesOf(earlier).filter(stands);
  const listed = all.flatMap((flag) => {
    const other = elsewhere(flag);
    return other === undefined
      ? [flag]
      : other.kind === "region"
        ? []
        : [`${pathOf(flag)}=${other.runs}`];
  });
  const known = (path: string) => given.has(path) || listed.some((one) => pathOf(one) === path);
  const kept =
    deployed === undefined || deployed.choices !== undefined || otherPreset
      ? listed
      : [...listed, ...unlistedChoices(deployed, target, known).filter(stands)];
  const lines: string[] = [];
  if (kept.length > 0) {
    lines.push(
      `Kept from the earlier design: ${listText(kept)}. Give another value with --set, or remove one from target.pins or target.choices in opscrew/plan.yaml.`,
    );
  }
  if (
    place.region !== undefined &&
    place.region !== target.region &&
    ![...given, ...kept.map(pathOf)].includes("region")
  ) {
    kept.unshift(`region=${place.region}`);
    lines.push(
      `The app stays in ${place.region}, where its network and data are. ${noMoveText({ target }, "region")}.`,
    );
  }
  // The compute an app runs on, with its settings: no choice of the user's, so the plan lists none.
  const stays =
    deployed !== undefined && deployed.compute !== target.compute && !known("compute")
      ? [`compute=${deployed.compute}`, ...settingsOf(deployed, "compute", known)]
      : [];
  if (deployed !== undefined && deployed.compute === target.compute && otherPreset) {
    // An option that OpsCrew picked, not the user, changes no sizes of what runs.
    const sizes = input.presetGiven ? [] : settingsOf(deployed, "compute", known);
    const now = target.components.compute?.config ?? {};
    const others = sizes.filter((flag) => chosenIn(flag) !== String(now[pathOf(flag).slice(8)]));
    stays.push(...others);
    if (others.length > 0) {
      lines.push(
        `The app keeps what it runs with now: ${listText(others)}. An option you choose with \`--option\` changes that.`,
      );
    }
  } else if (stays.length > 0) {
    lines.push(
      `The app stays on ${deployed?.compute}, where it runs. \`--set compute=${target.compute}\` moves it there: ${DELETES}.`,
    );
  }
  // By the state too: the earlier design may be one that no provision followed.
  const runsOn =
    deployed === undefined || previous === undefined
      ? []
      : await deployedComputes(deps.paths, previous);
  /** The compute the design moves a deployed app to, if any. */
  const moves = (to: string) => {
    const from = runsOn.length === 0 ? deployed?.compute : runsOn.find((one) => one !== to);
    if (from === undefined || from === to) return;
    const disk = SERVERS.includes(from) ? " and everything on its disk" : "";
    lines.push(`The app moves from ${from} to ${to}: ${DELETES}${disk}.`);
  };
  // The design's option says the preset.
  const choices = [...kept, ...setFlags].filter((flag) => !/^(pins\.|preset$)/.test(pathOf(flag)));
  const result = {
    choices: { choices },
    lines,
    ...(deployed === undefined ? {} : { deployed }),
  };
  const flags = [...stays, ...kept, ...setFlags];
  if (flags.length === 0) {
    moves(target.compute);
    return result;
  }
  try {
    const overridden = input.applyOverrides({ target, setFlags: flags });
    moves((overridden.target as CloudTarget).compute);
    return { ...result, overridden };
  } catch (error) {
    const without = stays.length === 0 ? undefined : withoutUnreached(target, deployed);
    if (without !== undefined) {
      try {
        const overridden = input.applyOverrides({ target: without.target, setFlags: flags });
        lines.push(
          `OpsCrew makes no ${without.left}: ${deployed?.compute} can't reach one in the app's private network, so the app keeps its own.`,
        );
        return { ...result, overridden };
      } catch {
        // The first error says what doesn't fit.
      }
    }
    const own = isUserFacingError(error) && error.hint !== undefined ? [error.hint] : [];
    const hint = [
      ...own,
      ...(deployed !== undefined &&
      [errorText(error), ...own].some((text) => /--set compute(?:\.service)?=/.test(text)) &&
      !own.some((text) => text.includes("with its address"))
        ? [`The app runs on ${deployed.compute}, and another compute moves it: ${DELETES}.`]
        : []),
      ...(kept.length === 0
        ? []
        : [
            `The earlier design's choices still count: ${listText(kept)}. Give another value with --set, or remove one from target.pins or target.choices in opscrew/plan.yaml, then run opscrew design again.`,
          ]),
    ];
    if (hint.length === own.length) throw error;
    throw new OpsCrewError("INVALID_INPUT", errorText(error), {
      hint: hint.join(" "),
      cause: error,
    });
  }
}
