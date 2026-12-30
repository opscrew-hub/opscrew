/**
 * How a snapshot copies each folder of an app (`storage.files.snapshot`,
 * `storage.volumes[].snapshot`) is each environment's own choice, though environments that run the
 * same code share the folders themselves: one can stop its app for the copy, another can't.
 */
import { type DeployPlan, isHostingTarget, type StorageVolume } from "@opscrew/plan-schema";
import { planFile } from "../runners/words";

type Storage = DeployPlan["storage"];
type Copy = StorageVolume["snapshot"];

/**
 * The choice in `storage` for the volume of this name, or without a name for the kept folder. With
 * `dir`, a volume that was renamed is found by its folder.
 */
export function folderCopy(storage: Storage, volume?: string, dir?: string): Copy {
  if (volume === undefined) return storage?.files?.snapshot;
  const volumes = storage?.volumes ?? [];
  const named = volumes.find(({ name }) => name === volume);
  return (named ?? volumes.find((other) => other.dir === dir))?.snapshot;
}

/** `storage` with each folder's choice replaced by what `choose` says; undefined leaves it out. */
export function withFolderCopies<S extends Storage>(
  storage: S,
  choose: (dir: string, volume?: string) => Copy,
): S {
  if (storage === undefined) return storage;
  const { files, volumes } = storage;
  const chosen = <F extends { dir: string; snapshot?: Copy }>(folder: F, volume?: string) => {
    const { snapshot: _was, ...rest } = folder;
    const snapshot = choose(folder.dir, volume);
    return snapshot === undefined ? rest : { ...rest, snapshot };
  };
  return {
    ...storage,
    ...(files === undefined ? {} : { files: chosen(files) }),
    ...(volumes === undefined
      ? {}
      : { volumes: volumes.map((volume) => chosen(volume, volume.name)) }),
  };
}

/** `storage` without any choice: the folders, which environments that run the same code share. */
export const withoutFolderCopies = <S extends Storage>(storage: S): S =>
  withFolderCopies(storage, () => undefined);

/**
 * `plan` with a choice for each folder that has none of its own from `opscrew/declared.yaml`: the
 * environment's `previous` plan's, else that of the plan it `followed` (prod's on the same branch,
 * or the source's of a promoted environment). `stopped` never goes into a Portainer, which can't
 * stop the app: a warning says what a snapshot does there instead. A hosting account has no choice,
 * so a warning names the one that is left out.
 */
export function keepFolderCopies(
  plan: DeployPlan,
  previous: DeployPlan | undefined,
  followed: DeployPlan | undefined,
): { plan: DeployPlan; lines: string[]; warnings: string[] } {
  const lines: string[] = [];
  const warnings: string[] = [];
  if (plan.storage === undefined) return { plan, lines, warnings };
  if (isHostingTarget(plan.target)) {
    const from = previous?.storage?.files?.snapshot === undefined ? followed : previous;
    const copy = from?.storage?.files?.snapshot;
    if (plan.storage.files && from && copy !== undefined && copy !== "live") {
      warnings.push(
        `Left out storage.files.snapshot ${copy} from ${planFile(from)}: a hosting account has no such choice, and a snapshot there copies ${plan.storage.files.dir} while the app runs.`,
      );
    }
    return { plan, lines, warnings };
  }
  const portainer = plan.target.provider === "portainer";
  const storage = withFolderCopies(plan.storage, (dir, volume) => {
    const declared = folderCopy(plan.storage, volume);
    if (declared !== undefined) return declared;
    const own = folderCopy(previous?.storage, volume, dir);
    const theirs = previous === followed ? undefined : folderCopy(followed?.storage, volume, dir);
    const [from, copy] = own === undefined ? [followed, theirs] : [previous, own];
    if (from === undefined || copy === undefined) return undefined;
    const field =
      volume === undefined ? "storage.files.snapshot" : `storage.volumes.${volume}.snapshot`;
    const file = planFile(from);
    if (portainer && copy === "stopped") {
      const instead = theirs === "stopped" ? undefined : theirs;
      warnings.push(
        `Left out ${field} stopped from ${file}: OpsCrew can't stop the app for a copy in a Portainer. ${
          instead === undefined
            ? portainerCopyText(plan, field, dir)
            : `This environment takes ${instead} from ${planFile(followed as DeployPlan)} instead. To choose another, set ${field} in ${planFile(plan)}.`
        }`,
      );
      return instead;
    }
    const kept = `${field} ${copy} from ${file}: it says how a snapshot copies ${dir}.`;
    lines.push(
      own === undefined
        ? `Took ${kept} To choose another for this environment, set ${field} in ${planFile(plan)}.`
        : theirs === undefined || (portainer && theirs === "stopped")
          ? `Kept ${kept} For the default, remove it in ${file}.`
          : `Kept ${kept} Without it there, this environment takes ${theirs} from ${planFile(followed as DeployPlan)}.`,
    );
    return copy;
  });
  return { plan: { ...plan, storage }, lines, warnings };
}

/** What a snapshot does with the folder `dir` of `plan`, in a Portainer, and what to choose there. */
function portainerCopyText(plan: DeployPlan, field: string, dir: string): string {
  const file = planFile(plan);
  if (plan.target.provider === "portainer" && plan.target.swarm === true) {
    const schedule =
      field === "storage.files.snapshot"
        ? ", which also lets scheduled snapshots of its databases run"
        : "";
    return `On a Docker Swarm there, no snapshot holds ${dir}: set ${field} to none in ${file}${schedule}, and back the folder up yourself.`;
  }
  return `A snapshot there copies ${dir} while the app runs, and a database in it may not open again after a restore. To choose that yourself, set ${field} to live in ${file}, or to none and back the folder up yourself.`;
}
