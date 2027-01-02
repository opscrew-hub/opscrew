import { canonicalJson, formatHtpasswdLine, isBcryptHash, OpsCrewError } from "@opscrew/core";
import {
  type CloudflareAccessSettings,
  type DeployPlan,
  DeployPlanSchema,
  type EncryptedFileMount,
  readArtifact,
  releasedByUser,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { writePlan } from "../shared";
import { changeGenerated } from "../shared/app-secrets";
import { promotesNothing } from "../shared/git-platform";
import { gitClient } from "../shared/github";
import { refuseMailServer } from "../shared/mail-server";
import { refuseOnCloud } from "../shared/managed-cloud";
import { followsBranch, requireBranch, requireBranchFree } from "./branches";
import { refuseClusterPromotion } from "./cluster-promotion";
import { requireNoDependents, requireNoOpenMove } from "./no-runner";
import { type RunnerAnswer, withRunner } from "./runner";
import { withDeploySource } from "./source";

/** What `opscrew env set <name>` changes: any of these. */
export interface EnvironmentSettings {
  /** `main`, or the environment it is promoted from ({@link withDeploySource}). */
  from?: string;
  /**
   * The branch whose pushes build and deploy it (its `cicd.branch`, {@link requireBranch}); a
   * promoted environment keeps it for when it is deployed from main again.
   */
  branch?: string;
  /** Where its deploy job runs, and its build ({@link withRunner}). */
  runner?: RunnerAnswer;
  /**
   * Opt-in HTTP Basic Auth (`security.basicAuth`, feature 055): username and optional realm go into
   * `plan.yaml`, while the locally computed bcrypt hash goes only into `generated_values.json`
   * (never committed to git). `null` turns it off and clears the local hash.
   */
  basicAuth?: { username: string; passwordHash: string; realm?: string } | null;
  /**
   * Opt-in Cloudflare Access (`security.cloudflareAccess`, feature 055): allowed email addresses
   * for one-time PIN login, or `null` to turn it off.
   */
  cloudflareAccess?: CloudflareAccessSettings | null;
  /**
   * Repo-relative path to a dotenv file encrypted with one of `ENCRYPTION_TOOLS`, which the
   * environment's own runner decrypts (`environment.encryptedEnvFile`, features 116 and 127,
   * FR-11607, FR-12701), or `null` to remove it.
   */
  encryptedEnvFile?: string | null;
  /**
   * Encrypted files the app reads (`environment.encryptedFiles`, FR-12707): `add` joins the ones
   * there, or takes the place of one at the same path in the container; with `removeOthers` only
   * `add` stays, and none when it is empty.
   */
  encryptedFiles?: { add: readonly EncryptedFileMount[]; removeOthers?: boolean };
  /** Keep the deploy secrets on the app's own server (`environment.secrets: server`, feature 122). */
  secrets?: "server";
}

/**
 * `opscrew env set <name>`: the settings given for the environment `deps.paths` belong to, each
 * checked (the branch with the project's git, then the source with that branch, then the runner
 * for that source, then environment protection against the plan schema) before the plan is
 * written, once and only when it changes, so a refused setting saves nothing. Its next provision
 * shows and applies the change. Returns the plan.
 */
export async function setEnvironment(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor" | "clock">,
  settings: EnvironmentSettings,
): Promise<DeployPlan> {
  const { paths } = deps;
  const before = await readArtifact("plan", paths.files.plan);
  await requireNoUnmigratedRuntimeSwitch(deps, before, `opscrew env set ${paths.environment}`);
  refuseMailServer(
    before,
    "opscrew env set",
    "it has no deploys to configure, and mailcow has its own login",
    "`opscrew provision` applies a change to its plan.",
  );
  let plan = before;
  if (settings.branch !== undefined) {
    const branch = await requireBranch(
      paths,
      gitClient(deps),
      settings.branch,
      releasedByUser(before),
    );
    plan = { ...plan, cicd: { ...plan.cicd, branch } };
  }
  if (settings.from !== undefined && settings.from !== "main") {
    refuseOnCloud(
      plan,
      "deploy an environment with another one's releases",
      `It deploys each push to its branch: \`opscrew env set ${paths.environment} --branch <branch>\` chooses which.`,
    );
    if (plan.target.provider === "kubernetes") {
      refuseClusterPromotion(paths.environment, settings.from);
    }
    const why = promotesNothing(plan.cicd.provider, paths.environment, settings.from);
    if (why !== undefined) {
      throw new OpsCrewError("INVALID_INPUT", `${why} Nothing was changed.`, {
        hint: "Give it a branch of its own instead: `--from main --branch <branch>`.",
      });
    }
  }
  if (settings.from !== undefined) {
    plan = await withDeploySource(paths, plan, settings.from);
  }
  if (settings.encryptedEnvFile === null && plan.environment?.encryptedEnvFile !== undefined) {
    const { encryptedEnvFile: _prevFile, ...restEnv } = plan.environment;
    plan = { ...plan, environment: restEnv };
  }
  if (
    settings.encryptedFiles?.removeOthers === true &&
    plan.environment?.encryptedFiles !== undefined
  ) {
    const { encryptedFiles: _prevFiles, ...restEnv } = plan.environment;
    plan = { ...plan, environment: restEnv };
  }
  if (settings.runner !== undefined) {
    plan = await withRunner(paths, plan, settings.runner, settings.secrets);
    await requireNoDependents(paths, plan, "Nothing was changed.");
    if (!releasedByUser(before)) await requireNoOpenMove(paths, plan);
    // With a pipeline again, each push to its branch deploys it: no other environment's then.
    if (releasedByUser(before) && !releasedByUser(plan) && followsBranch(plan)) {
      await requireBranchFree(paths, plan.cicd.branch);
    }
  }
  const added = settings.encryptedFiles?.add ?? [];
  if (typeof settings.encryptedEnvFile === "string" || added.length > 0) {
    const current = plan.environment ?? {
      deploySource: { from: "main" as const },
      runner: "github" as const,
    };
    const parsed = DeployPlanSchema.safeParse({
      ...plan,
      environment: {
        ...current,
        ...(typeof settings.encryptedEnvFile === "string"
          ? { encryptedEnvFile: settings.encryptedEnvFile }
          : {}),
        ...(added.length === 0
          ? {}
          : {
              encryptedFiles: [
                ...(current.encryptedFiles ?? []).filter(
                  ({ mountPath }) => !added.some((file) => file.mountPath === mountPath),
                ),
                ...added,
              ],
            }),
      },
    });
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const field = first && first.path.length > 0 ? `${first.path.join(".")} ` : "";
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${field}${first?.message ?? "Invalid setting of an encrypted file."} Nothing was changed.`,
      );
    }
    plan = parsed.data;
  }
  if (settings.secrets !== undefined) {
    const current = plan.environment ?? {
      deploySource: { from: "main" as const },
      runner: "github" as const,
    };
    const parsed = DeployPlanSchema.safeParse({
      ...plan,
      environment: { ...current, secrets: settings.secrets },
    });
    if (!parsed.success) {
      const [first] = parsed.error.issues;
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${first?.path.join(".")} ${first?.message}. Nothing was changed.`,
      );
    }
    plan = parsed.data;
  }
  let basicAuthEntry: string | null | undefined;
  if (settings.basicAuth !== undefined || settings.cloudflareAccess !== undefined) {
    const { basicAuth: prevBasic, cloudflareAccess: prevAccess, ...restSecurity } = plan.security;
    let nextBasic: { username: string; realm?: string } | null | undefined = prevBasic;
    if (settings.basicAuth === null) {
      nextBasic = null;
      basicAuthEntry = null;
    } else if (settings.basicAuth !== undefined) {
      const { username, passwordHash, realm } = settings.basicAuth;
      if (!isBcryptHash(passwordHash)) {
        throw new OpsCrewError(
          "INVALID_INPUT",
          "The HTTP Basic Auth password hash must be a valid bcrypt hash ($2a$, $2b$, or $2y$). Nothing was changed.",
        );
      }
      deps.redactor.addLiteral(passwordHash, "basic-auth-hash");
      const entry = formatHtpasswdLine(username, passwordHash).trimEnd();
      deps.redactor.addLiteral(entry, "basic-auth");
      basicAuthEntry = entry;
      const nextRealm = realm ?? prevBasic?.realm;
      nextBasic = { username, ...(nextRealm === undefined ? {} : { realm: nextRealm }) };
    }
    const nextAccess =
      settings.cloudflareAccess === undefined ? prevAccess : settings.cloudflareAccess;
    const nextSecurity = {
      ...restSecurity,
      ...(nextBasic === null || nextBasic === undefined ? {} : { basicAuth: nextBasic }),
      ...(nextAccess === null || nextAccess === undefined ? {} : { cloudflareAccess: nextAccess }),
    };
    const parsed = DeployPlanSchema.safeParse({ ...plan, security: nextSecurity });
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      const field = first && first.path.length > 0 ? `${first.path.join(".")} ` : "";
      throw new OpsCrewError(
        "INVALID_INPUT",
        `${field}${(first?.message ?? "Invalid environment protection setting").replace(/\.$/, "")}. Nothing was changed.`,
      );
    }
    plan = parsed.data;
  }
  const planChanged = canonicalJson(plan) !== canonicalJson(before);
  if (planChanged) {
    await writePlan(deps, paths.files.plan, plan);
  }
  if (basicAuthEntry !== undefined) {
    await changeGenerated(deps, ({ basicAuth: _prev, ...rest }) =>
      basicAuthEntry === null ? rest : { ...rest, basicAuth: basicAuthEntry },
    );
  }
  return planChanged ? plan : before;
}
