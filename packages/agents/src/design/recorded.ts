import { OpsCrewError } from "@opscrew/core";
import {
  type DeployPlan,
  type DeployProvider,
  type DeployTarget,
  type DesignOption,
  isCloudProvider,
  isManagedCloudTarget,
} from "@opscrew/plan-schema";

/** What decides whether a plan still is on the option its `designOption` names. */
interface PlanPlace {
  provider: DeployProvider;
  location?: string;
  serverType?: string;
}

/**
 * Where a plan's target runs, in a design option's terms. Only a target OpsCrew sizes or places
 * has a location and a server type: a server the user owns, a Portainer, a hosting account, this
 * computer and a site with no server have neither.
 */
function placeOf(target: DeployTarget): PlanPlace {
  if (isManagedCloudTarget(target)) {
    return { provider: target.provider, location: target.region, serverType: target.compute };
  }
  if (target.provider === "own" && target.created !== undefined) {
    const { provider, location, serverType } = target.created;
    return { provider, serverType, ...(location === undefined ? {} : { location }) };
  }
  if (isCloudProvider(target.provider) && "serverType" in target) {
    return {
      provider: target.provider,
      location: target.location,
      serverType: target.serverType,
    };
  }
  return { provider: target.provider };
}

/**
 * True when `plan` still runs where `option` puts it. `provider` is the requirements', which every
 * option on offer is at: a server OpsCrew creates and sets up as one the user owns has an `own`
 * option that doesn't name it.
 */
function isOn(plan: DeployPlan, option: DesignOption, provider: DeployProvider): boolean {
  const place = placeOf(plan.target);
  return (
    place.provider === provider &&
    (place.location === undefined || place.location === option.target.location) &&
    (place.serverType === undefined || place.serverType === option.target.serverType)
  );
}

/**
 * The option `plan` records (`designOption`), when it is still on offer and the plan still is on
 * it: a retarget or an applied resize changes the target without running design.
 */
export function currentOption(
  plan: DeployPlan | undefined,
  options: readonly DesignOption[],
  provider: DeployProvider,
): DesignOption | undefined {
  if (plan?.designOption === undefined) return undefined;
  const option = options.find(({ id }) => id === plan.designOption);
  return option !== undefined && isOn(plan, option, provider) ? option : undefined;
}

/**
 * {@link currentOption} for a run that can ask nobody, which must never move the app to another
 * target by accident. `command` is the `opscrew design` that designs this environment.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the recorded option is no longer on offer, or the
 * plan is no longer on it.
 */
export function requireCurrentOption(
  plan: DeployPlan & { designOption: string },
  options: readonly DesignOption[],
  provider: DeployProvider,
  command: string,
): DesignOption {
  const current = currentOption(plan, options, provider);
  if (current !== undefined) return current;
  const recorded = plan.designOption;
  const why = options.some(({ id }) => id === recorded)
    ? `The app's target changed after the design option "${recorded}" was chosen${nowText(placeOf(plan.target))}, so OpsCrew can't tell which option you want.`
    : `The design option chosen before, "${recorded}", is not on offer now, so OpsCrew can't tell which option you want.`;
  throw new OpsCrewError("PHASE_PRECONDITION", `${why} The plan was not changed.`, {
    hint: `Choose one yourself: run \`${command} --option <id>\` with one of: ${options.map(({ id }) => id).join(", ")}.`,
  });
}

function nowText({ location, serverType }: PlanPlace): string {
  if (serverType === undefined) return "";
  return ` (it is ${serverType}${location === undefined ? "" : ` in ${location}`} now)`;
}
