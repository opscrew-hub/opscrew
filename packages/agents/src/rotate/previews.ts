/**
 * What `opscrew rotate` does for pull requests' previews (ADR 0026): nothing for a preview's own
 * values, which are made where it runs; and for the preview gate of a Docker Swarm in the user's
 * Portainer (feature 113, plan.md D7), GitHub's token at the gate and the gate's tunnel token, each
 * through provision's own steps, so what a rotation changes at the gate is a stack plan the user
 * approves with the typed `<app>-<env>`.
 */
import { OpsCrewError } from "@opscrew/core";
import { hasPreviewGate } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { commandFlags } from "../environments/choice";
import { requireNoCloudflareMove } from "../provision/guard";
import { type RunProvisionOptions, runProvision } from "../provision/run";
import type { ProvisionResult, ProvisionServices } from "../provision/types";
import { type RefreshRecoveryResult, refreshRecoveryCopy } from "../secrets";
import { hasDeployment } from "../shared";
import type { TunnelConnectors } from "./infra-connectors";
import { recordRotation } from "./record";

/**
 * Refuses to rotate the values of a preview environment's services and app: OpsCrew keeps none.
 * @throws OpsCrewError `INVALID_INPUT`, before any change.
 */
export function refusePreviewServices(plan: DeployPlan, environment: string, flags: string): void {
  if (plan.environment?.previews === undefined) return;
  const gate = hasPreviewGate(plan);
  const [where, credential, name] = gate
    ? (["at the preview gate", "the gate's token", "preview-token"] as const)
    : (["on the preview server", "its preview key", "preview-key"] as const);
  throw new OpsCrewError(
    "INVALID_INPUT",
    `${environment} is a preview environment: each preview makes its own values ${where}, so OpsCrew keeps none to rotate. Nothing was changed.`,
    { hint: `Only ${credential} is OpsCrew's: \`opscrew rotate ${name}${flags}\`.` },
  );
}

/** Provision, or a test's stand-in. */
type Provision = (options: RunProvisionOptions) => Promise<ProvisionResult>;

interface GateRotationOptions {
  /** Provision's services (tests: the user's Portainer, GitHub and Cloudflare). */
  services?: ProvisionServices;
  /** Default: `runProvision`. */
  provision?: Provision;
}

function provisionOf(deps: PhaseDeps, options: GateRotationOptions): Provision {
  const { services, provision } = options;
  return (
    provision ??
    ((input) => runProvision(deps, { ...input, ...(services === undefined ? {} : { services }) }))
  );
}

/**
 * Gives the preview gate and GitHub a new token: provision with one that isn't in use yet
 * (`replaceTokens.previewGate`), which first asks approval for the gate's stack plan, with the new
 * token's hash, then for GitHub's secret. A refused or failed run is gone on with by the next one.
 * @throws OpsCrewError `INVALID_INPUT` without a gate, `PHASE_PRECONDITION` before it is set up, and
 * provision's own.
 */
export async function rotatePreviewToken(
  deps: PhaseDeps,
  plan: DeployPlan,
  options: GateRotationOptions = {},
): Promise<{ copy: RefreshRecoveryResult }> {
  requireNoCloudflareMove(plan);
  const { root, environment, app } = deps.paths;
  const flags = await commandFlags(root, environment, app);
  if (!hasPreviewGate(plan)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${environment} environment has no preview gate, so it has no preview token. Nothing was changed.`,
      { hint: `\`opscrew rotate${flags}\` lists what can be rotated.` },
    );
  }
  if (!hasDeployment(plan)) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The previews of ${environment} aren't set up yet, so there is no token to replace. Nothing was changed.`,
      { hint: `Run \`opscrew provision${flags}\` first: it makes one.` },
    );
  }
  deps.reporter.info(
    "The preview gate gets the hash of a new token, then GitHub gets the token, each with its own approval. A pull request's run between the two is refused; start it again afterwards.",
  );
  await provisionOf(deps, options)({ replaceTokens: { previewGate: true }, push: false });
  await recordRotation(deps, ["preview-token"]);
  deps.reporter.success(
    `The preview gate of ${environment} and GitHub have a new token, and the gate refuses the old one.`,
  );
  return { copy: await refreshRecoveryCopy(deps, plan) };
}

/**
 * The connector in the preview gate's stack, for `opscrew rotate tunnel-token`: provision gives the
 * gate the token the infrastructure state holds, so `check` is its plan without changing anything,
 * which must leave the gate as it is, and `restart` is provision itself.
 */
export function previewGateConnectors(
  deps: PhaseDeps,
  input: GateRotationOptions & { command: string },
): TunnelConnectors {
  const provision = provisionOf(deps, input);
  return {
    check: async () => {
      // The gate's plan has a name to type only when it changes something.
      const { typedNames } = await provision({ planOnly: true, push: false, secrets: false });
      if (typedNames === undefined) return;
      const { root, environment, app } = deps.paths;
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        "The preview gate in your Portainer has changes besides the rotation's (its plan is shown above), so OpsCrew doesn't rotate the tunnel's token yet. Nothing was changed.",
        {
          hint: `Run \`opscrew provision${await commandFlags(root, environment, app)}\` first so the gate is as the plan says, then run \`${input.command}\` again.`,
        },
      );
    },
    restart: async () => {
      await provision({ push: false, secrets: false });
    },
  };
}
