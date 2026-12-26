/**
 * The bucket on Google Cloud that an app takes along to its new server (feature 104, plan.md decision
 * 10): one that it reaches with an S3 client and a key, which work from anywhere. Nothing is copied:
 * the app keeps the bucket's name, its address and the key. The key's secret is in Secret Manager
 * alone (feature 109), which goes with the rest of the app there, so the move reads it from there into
 * the app's own values.
 */

import { OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { fileKeyPlace, readFileKeys } from "../gcp/file-key";
import { gcpSecretId } from "../gcp/project";
import { storageVariableKind } from "../shared/app-env";
import {
  bucketSignIn,
  connectedBucketValue,
  KEY_ID_VARIABLE,
  KEY_SECRET_VARIABLE,
  MANAGED_BUCKET,
  MANAGED_KEY_ID,
  MANAGED_KEY_SECRET,
} from "../shared/cloud-bucket";
import { appBucketName } from "../shared/cloud-bucket-life";
import type { ManagedDatabaseAt } from "../shared/managed-cloud";
import { olderPackage } from "../snapshot/cloud";
import { cloudNameOf } from "./managed-side";

/** Whether the app keeps its bucket at the cloud when it moves to a server. */
export const keepsBucket = (old: Pick<DeployPlan, "target">): boolean =>
  bucketSignIn(old) === "key";

const settingOf = (name: string, old: Pick<DeployPlan, "target">) =>
  connectedBucketValue(name, storageVariableKind(name), old);

/** The app's variables that lead it to that bucket: its own ones on the server. */
export const bucketVariables = (old: DeployPlan): DeployPlan["app"]["env"] =>
  keepsBucket(old)
    ? old.app.env
        .filter(({ name, source }) => source === "derived" && settingOf(name, old) !== undefined)
        .map((variable) => ({ ...variable, source: "user" as const }))
    : [];

/** The bucket that comes along, before the move starts. */
export interface KeptBucket {
  readonly name: string;
  /** Reads the values of {@link bucketVariables}, the key's secret among them. */
  values(): Promise<Record<string, string>>;
}

/**
 * Looks at the bucket and its key; `undefined` for an app that takes none along. It reads no secret.
 * @throws OpsCrewError `PHASE_PRECONDITION` when the key isn't whole; nothing changed.
 */
export async function keptBucket(
  deps: PhaseDeps,
  old: DeployPlan,
  { connector, region }: Pick<ManagedDatabaseAt, "connector" | "region">,
  outputs: Readonly<Record<string, unknown>>,
): Promise<KeptBucket | undefined> {
  if (!keepsBucket(old)) return undefined;
  const cloud = cloudNameOf(old.target.provider);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  const name = await appBucketName(deps.paths, old);
  const place = fileKeyPlace(deps, { plan: old, connector, region, outputs });
  const keys = place === undefined ? undefined : await readFileKeys(deps, place);
  if (
    name === undefined ||
    keys?.current === undefined ||
    !keys.complete ||
    keys.unfinished.length > 0
  ) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app's bucket on ${cloud} has no whole key yet, and the app needs it on the server too. Nothing was changed.`,
      {
        hint: `Run \`opscrew provision${flags}\`, which makes the key, then run the same command again.`,
      },
    );
  }
  if (keys.older.length > 0) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The key of the app's bucket on ${cloud} is being replaced: the old one is still there. Nothing was changed.`,
      { hint: `Run \`opscrew rotate storage${flags}\`, then run the same command again.` },
    );
  }
  const read = connector.readSecret;
  if (read === undefined) throw olderPackage(old, "read the key of the app's bucket");
  const stored = async (variable: string): Promise<string> => {
    const value = await read({ region, name: gcpSecretId(old.app.name, environment, variable) });
    if (value !== undefined && value !== "") return value;
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${cloud}'s Secret Manager has no value of ${variable}, which the app reaches its bucket with. Nothing was changed.`,
      { hint: `Run \`opscrew provision${flags}\`, then run the same command again.` },
    );
  };
  return {
    name,
    values: async () => {
      const real: Record<string, string> = {
        [MANAGED_BUCKET]: name,
        [MANAGED_KEY_ID]: await stored(KEY_ID_VARIABLE),
        [MANAGED_KEY_SECRET]: await stored(KEY_SECRET_VARIABLE),
      };
      return Object.fromEntries(
        bucketVariables(old).map((variable) => {
          const value = settingOf(variable.name, old) ?? "";
          return [variable.name, real[value] ?? value];
        }),
      );
    },
  };
}
