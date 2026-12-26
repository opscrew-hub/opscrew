/**
 * How the edge provider in front of an app proves itself to the app's server, in `opscrew
 * provision` (ADR 0038 D6): a secret header or a client certificate, each set through the
 * provider's API under a plan of its own, never in Terraform state. A run that applies and a
 * `--plan-only` run take the same path.
 */
import type { FetchLike } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { edgeProvider } from "@opscrew/edge-providers";
import { tunnelMode, usesOriginMtls, usesSharedOriginHeader } from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { ServerAddress } from "../shared";
import {
  ensureEdgeOriginToken,
  formatEdgeOriginTokenSecret,
  syncEdgeOriginHeader,
  type ThirdPartyEdgeSetup,
} from "./edge-origin-token";
import { type OriginMove, syncOriginMtls } from "./fastly-origin-mtls";
import { readOriginTlsValues } from "./origin-tls";
import { keepShownHash } from "./pending-plans";
import { follows } from "./plan-steps";
import type { LaterPlan } from "./types";

/** What {@link edgeOriginStep} needs of the run. */
export interface EdgeOriginStepInput {
  plan: DeployPlan;
  /** The provider in front of the app when it isn't Cloudflare. */
  edge: ThirdPartyEdgeSetup | undefined;
  /** The infrastructure's outputs, which name the provider's resource. */
  outputs: () => Promise<Record<string, unknown>>;
  /** The address the provider reaches the app's server at. */
  address: ServerAddress | undefined;
  command: string;
  fetch?: FetchLike | undefined;
  /** Show the plans only: the provider is asked what it holds, never changed. */
  planOnly?: boolean;
  /** With `planOnly`: the infrastructure plan shown before has changes to apply. */
  pending?: boolean;
  later?: LaterPlan[];
  /** A move to another server, which changes the origin of an edge with a client certificate. */
  move?: OriginMove | undefined;
}

/** What {@link edgeOriginStep} did, or with `planOnly` showed. */
export interface EdgeOriginStepResult {
  /** The header's secret, for the app's deploy. */
  token?: string;
  /** With `planOnly`: the hash of each plan that waits. */
  hashes: { originHeaderPlanHash?: string; originMtlsPlanHash?: string };
}

/** The output `name` as text; `undefined` when the infrastructure doesn't have it (yet). */
function outputText(
  outputs: Record<string, unknown>,
  name: string | undefined,
): string | undefined {
  const value = name === undefined ? undefined : outputs[name];
  return value === undefined || value === null || value === "" ? undefined : String(value);
}

/** The secret header, then the client certificate, for the edge provider that uses either. */
export async function edgeOriginStep(
  deps: PhaseDeps,
  input: EdgeOriginStepInput,
): Promise<EdgeOriginStepResult> {
  const { plan, edge, command } = input;
  const planOnly = input.planOnly === true;
  const header = usesSharedOriginHeader(plan);
  const mtls = usesOriginMtls(plan);
  if (edge === undefined || tunnelMode(plan) || !(header || mtls)) return { hashes: {} };
  const { displayName, terraform } = edgeProvider(edge.id);
  const idOutput = terraform.root?.resourceIdOutput;
  const backendOutput = terraform.root?.backendNameOutput;
  const outputs = await input.outputs();
  const id = outputText(outputs, idOutput);
  const common = {
    apiKey: edge.apiKey,
    command,
    ...(input.fetch === undefined ? {} : { fetch: input.fetch }),
    ...(planOnly ? { planOnly } : {}),
  };
  const result: EdgeOriginStepResult = { hashes: {} };

  if (header) {
    const token = await ensureEdgeOriginToken(deps);
    result.token = formatEdgeOriginTokenSecret(token);
    if (id === undefined) {
      if (!planOnly) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `OpsCrew could not read ${displayName}'s resource id (${idOutput ?? "unknown output"}) from Terraform state, so it did not configure the origin-verification header or deploy secret.`,
          {
            hint: "Check that the edge resource exists in Terraform state, then run `opscrew provision` again.",
          },
        );
      }
      follows(deps, input.later, {
        plan: `the plan for the header ${displayName} proves itself with`,
        why: `The plan for the header ${displayName} proves itself with to your server follows once the infrastructure plan is applied, because it needs ${displayName}'s resource: applying that shows it and asks for its approval separately.`,
      });
    } else {
      const { plan: planned, applied } = await syncEdgeOriginHeader(deps, plan, {
        ...common,
        resourceId: id,
        token: token.current,
        shown: (hash) => keepShownHash(deps.paths, hash),
      });
      if (planOnly && !applied && planned.action !== "noop") {
        result.hashes.originHeaderPlanHash = planned.hash;
      }
    }
  }

  if (mtls) {
    const backend = outputText(outputs, backendOutput);
    // The plan names the service's active version, which applying the infrastructure changes.
    if (planOnly && (input.pending === true || id === undefined || backend === undefined)) {
      follows(deps, input.later, {
        plan: `the plan for the client certificate ${displayName} proves itself with`,
        why: `The plan for the client certificate ${displayName} proves itself with to your server, when it needs a change, follows once the infrastructure plan is applied: applying that shows it and asks for its approval separately.`,
        when: "if it needs a change",
      });
      return result;
    }
    if (id === undefined || backend === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `OpsCrew could not read ${displayName}'s service or backend id (${idOutput ?? "unknown"} / ${backendOutput ?? "unknown"}) from Terraform state, so it did not configure origin mTLS.`,
        {
          hint: "Check that the edge service exists in Terraform state, then run `opscrew provision` again.",
        },
      );
    }
    const values = await readOriginTlsValues(deps);
    if (values.ORIGIN_PULL_CERT === undefined || values.ORIGIN_PULL_KEY === undefined) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `This computer holds no origin mTLS client certificate or key for ${displayName}, so OpsCrew did not update the edge backend.`,
        { hint: `Run \`${command}\` again to regenerate the local origin mTLS keypair.` },
      );
    }
    const originAddress = input.address?.ipv4 ?? input.address?.ipv6;
    const { plan: planned, applied } = await syncOriginMtls(deps, plan, {
      ...common,
      serviceId: id,
      backendName: backend,
      clientCertPem: values.ORIGIN_PULL_CERT,
      clientKeyPem: values.ORIGIN_PULL_KEY,
      ...(values.ORIGIN_TLS_CA_CERT === undefined
        ? {}
        : { originCaCertPem: values.ORIGIN_TLS_CA_CERT }),
      ...(originAddress === undefined ? {} : { originAddress }),
      move: input.move,
      shown: (hash) => keepShownHash(deps.paths, hash),
    });
    if (planOnly && !applied && planned.action !== "noop") {
      result.hashes.originMtlsPlanHash = planned.hash;
    }
  }
  return result;
}
