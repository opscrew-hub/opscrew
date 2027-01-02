/**
 * `opscrew release keys` (feature 123, FR-12315): who may sign a release. A change goes straight to the
 * app's server, by a host plan approved by its hash, and asks the Git host nothing, so a stolen key is
 * out while the host is off, or is the thief's. The plan file follows it.
 */
import { resolve } from "node:path";
import { listText, OpsCrewError, readTextIfExists } from "@opscrew/core";
import { type DeployPlan, DeployPlanSchema, type SigningKey } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../../context";
import { writePlanIfChanged } from "../../shared/plan-file";
import { withApprovals } from "../../shared/approvals";
import { asLastProvisioned, provisionedPlanSha256 } from "../../shared/provisioned-plan";
import { type ReleasedEnvironment, releasedEnvironment } from "../environment";
import { refuse } from "../follow";
import {
  endSignedReleases,
  ensureSignedReleases,
  type SignedReleasesOutcome,
  type SignedReleasesServices,
} from "./setup";
import { needsTouch, testSignature } from "./signing-key";

export interface SigningKeysChange {
  /** A new key's name, and its `.pub` file; without one, the key Git signs with on this computer. */
  add?: { name: string; file?: string | undefined };
  /** The name of a key that may no longer release. */
  remove?: string;
  /** No signed releases any more. */
  off?: boolean;
  /** `--plan-only`: show the host plan, and change nothing. */
  planOnly?: boolean;
  services?: SignedReleasesServices;
}

export interface SigningKeysResult {
  changed: boolean;
  /** One sentence for the run's report. */
  summary: string;
  nextSteps: string[];
}

const keysOf = (plan: DeployPlan): readonly SigningKey[] =>
  plan.environment?.signedReleases?.keys ?? [];

/** `plan` with these keys, as the plan schema takes it; without any, without the setting. */
function withKeys(plan: DeployPlan, keys: readonly SigningKey[]): DeployPlan {
  const { signedReleases, ...environment } = plan.environment ?? {
    deploySource: { from: "main" as const },
  };
  const next = DeployPlanSchema.safeParse({
    ...plan,
    environment:
      keys.length === 0
        ? environment
        : { ...environment, signedReleases: { ...signedReleases, keys } },
  });
  if (next.success) {
    if (!asLastProvisioned(plan) || plan.deployment.provisionedBy === undefined) return next.data;
    // Nothing else changed, so what the last provision made is still what the plan asks for.
    const provisionedPlanSha = provisionedPlanSha256(next.data, plan.deployment.provisionedBy);
    return {
      ...next.data,
      deployment: { ...next.data.deployment, provisionedPlanSha256: provisionedPlanSha },
    };
  }
  const [issue] = next.error.issues;
  const field = issue?.path.at(-1);
  const what =
    field === "name" ? "The key's name" : field === "publicKey" ? "The key" : "The setting";
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${what} ${(issue?.message ?? "is not valid").replace(/\.$/, "")}. Nothing was changed.`,
  );
}

/** The public key to add: the file's one line, or the key that Git signs with here. */
async function publicKeyOf(deps: PhaseDeps, file: string | undefined): Promise<string> {
  if (file === undefined) return (await testSignature(deps, [])).publicKey;
  const text = await readTextIfExists(resolve(deps.paths.root, file));
  if (text !== undefined) return text.trim();
  throw new OpsCrewError("INVALID_INPUT", `There is no file ${file}. Nothing was changed.`, {
    hint: "Name the key's .pub file, or leave --key out to add the key Git signs with here.",
  });
}

/** The keys after `change`. */
async function keysAfter(
  { deps, plan, flags }: ReleasedEnvironment,
  change: SigningKeysChange,
): Promise<readonly SigningKey[]> {
  let keys = keysOf(plan);
  const { add, remove } = change;
  const names = keys.map(({ name }) => name);
  if (remove !== undefined) {
    if (!names.includes(remove)) {
      throw refuse(
        `The plan has no signing key called ${remove}.`,
        names.length === 0 ? "It has none at all." : `It has ${listText(names)}.`,
      );
    }
    keys = keys.filter(({ name }) => name !== remove);
  }
  if (add !== undefined) {
    if (keys.some(({ name }) => name === add.name)) {
      throw refuse(
        `The plan has a signing key called ${add.name} already.`,
        `Give the new one another name. To replace a key: \`opscrew release keys${flags} --remove ${add.name} --add <new name>\`.`,
      );
    }
    keys = [...keys, { name: add.name, publicKey: await publicKeyOf(deps, add.file) }];
  }
  if (remove !== undefined && keys.length === 0) {
    throw refuse(
      `${remove} is the only key that can release, and a list without keys isn't possible.`,
      `Add its replacement in the same command (\`--add <name>\`), or end the signed releases with \`opscrew release keys${flags} --off\`.`,
    );
  }
  return keys;
}

/**
 * Changes who may sign a release, on the app's server and in the plan; without a change it brings the
 * server in line with the plan.
 * @throws OpsCrewError `PHASE_PRECONDITION`, `INVALID_INPUT` or `APPROVAL_REFUSED`; nothing was changed.
 */
export async function changeSigningKeys(
  deps: PhaseDeps,
  change: SigningKeysChange = {},
): Promise<SigningKeysResult> {
  const environment = await releasedEnvironment(deps, "change who may sign releases");
  const { plan, flags } = environment;
  const installed = plan.deployment.signedReleases !== undefined;
  const provision = `\`opscrew provision${flags}\``;
  if (change.off === true && (change.add !== undefined || change.remove !== undefined)) {
    throw refuse("--off ends the signed releases, so it takes no other change.", "Leave them out.");
  }
  if (keysOf(plan).length === 0 && !installed && change.add === undefined) {
    if (change.off === true) {
      return { changed: false, summary: "No signed releases were on.", nextSteps: [] };
    }
    throw refuse(
      "No key can sign a release of this environment yet.",
      `\`opscrew release keys${flags} --add <name>\` adds the key Git signs with on this computer.`,
    );
  }
  const keys = change.off === true ? [] : await keysAfter(environment, change);
  const next = withKeys(plan, keys);
  for (const { name, publicKey } of keys) {
    deps.reporter.info(
      `Can release: ${name}${needsTouch(publicKey) ? ", a security key" : ""}`,
    );
  }
  const planOnly = change.planOnly === true;
  const save = (to: DeployPlan) => writePlanIfChanged(deps, to);
  const commit = `commit ${deps.paths.files.plan.slice(deps.paths.root.length + 1).replaceAll("\\", "/")}, so that other computers and the next provision have the same keys.`;

  if (!installed) {
    if (!planOnly) await save(next);
    return {
      changed: !planOnly,
      summary: planOnly
        ? "The plan file would change; nothing is on the server yet."
        : "The plan has the signing keys; nothing is on the server yet.",
      nextSteps: [
        `run ${provision}: it sets the signed releases up on the app's server, after your approval.`,
      ],
    };
  }

  const input = {
    services: change.services,
    phase: "provision" as const,
    command: `opscrew release keys${flags}`,
    planOnly,
    record: save,
  };
  const outcome: SignedReleasesOutcome =
    keys.length === 0
      ? await endSignedReleases(deps, next, input)
      : await ensureSignedReleases(deps, next, { ...input, host: "server" });
  if (planOnly) {
    return { changed: false, summary: "Nothing was changed.", nextSteps: [] };
  }
  await save(withApprovals(outcome.plan, [outcome]));
  const changed = outcome.approval !== undefined;
  return {
    changed,
    summary:
      keys.length === 0
        ? "Ended the signed releases on the app's server."
        : changed
          ? "Changed who can sign releases on the app's server."
          : "The app's server was as the plan says.",
    nextSteps:
      keys.length === 0
        ? [
            `run ${provision}: its pull request takes the script of the signed releases out of the repository.`,
            `release with \`opscrew release${flags}\`, as before.`,
          ]
        : changed
          ? [commit]
          : [],
  };
}
