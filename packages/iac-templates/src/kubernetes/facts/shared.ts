/** What several databases' rows share. */
import type { DeployPlan, PlanService } from "@opscrew/plan-schema";
import { renderContext, serviceSpec } from "../../catalog";
import { partRestore, type SnapshotPart } from "../../workflow/snapshots";

/** The load a server's restore runs for `part`, against `host`. */
export function loadOf(part: SnapshotPart, host: string, file: string): string {
  const load = partRestore({ ...part, name: host }).load?.(file);
  if (load === undefined) throw new Error(`${part.name} can't be loaded while it runs.`);
  return load;
}

/** The catalog's start of `service` with its data in `folder`, which it makes first, and `more` arguments. */
export function catalogCommand(
  plan: DeployPlan,
  service: PlanService,
  folder: string,
  more: readonly string[],
): string[] {
  const command = serviceSpec(service.kind).command?.(renderContext(plan, service)) ?? [];
  const [shell, flag, script] = command;
  if (shell === undefined || flag === undefined || script === undefined || command.length > 3) {
    throw new Error(`The start of ${service.kind} is no script.`);
  }
  return [shell, flag, `mkdir -p ${folder} && ${script} ${more.join(" ")}`];
}

/** The file that says a dump that runs beside its load has failed: sh gives a pipe's last result only. */
const CUT = "/tmp/opscrew-cut";

/** `dump` piped into `load`, which passes only when both did. */
export const piped = (dump: string, load: string): string =>
  `rm -f ${CUT} && { ${dump} || : > ${CUT}; } | { ${load}; } && [ ! -e ${CUT} ]`;

/** Ends the script with what a rotation has to say of `host`. */
export const refused = (said: string): string => `{ echo "OpsCrew: ${said}" >&2; exit 1; }`;
