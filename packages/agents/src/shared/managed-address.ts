/**
 * The address of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86), read from the
 * infrastructure's outputs for `opscrew status` and `opscrew verify`: the load balancer's DNS name,
 * the Container App's host name, the global load balancer's IP or the server's address.
 */
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import { errorText, OpsCrewError } from "@opscrew/core";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { chooseEngine } from "./engine";

type AddressDeps = Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor" | "clock">;

/**
 * The outputs of the managed root's state, which it keeps beside its files; `undefined` before the
 * first apply.
 * @throws what the engine says when no OpenTofu or Terraform is there or it can't read them.
 */
async function readOutputs(
  deps: AddressDeps,
  plan: Pick<DeployPlan, "infra">,
  engine: IacEngine | undefined,
): Promise<Record<string, unknown> | undefined> {
  const dir = path.resolve(deps.paths.root, plan.infra.dir);
  const state = await stat(path.join(dir, "terraform.tfstate")).catch(() => undefined);
  if (state === undefined || state.size === 0) return undefined;
  const reader = engine ?? (await chooseEngine(deps, plan.infra.engine));
  return reader.output(dir, { env: deps.env });
}

/** The first of `outputs` that `values` holds as text. */
function firstText(
  values: Record<string, unknown> | undefined,
  outputs: readonly string[],
): string | undefined {
  for (const name of outputs) {
    const value = values?.[name];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * The first of `outputs` that the managed root's state holds as text; `undefined` before the first
 * apply, or when it can't be read: status and verify then go on without the address.
 */
export async function readManagedAddress(
  deps: AddressDeps,
  plan: Pick<DeployPlan, "infra">,
  outputs: readonly string[],
  engine?: IacEngine,
): Promise<string | undefined> {
  return firstText(await readOutputs(deps, plan, engine).catch(() => undefined), outputs);
}

/** An id of the environment's own resources, for {@link readOwnId}. */
export interface OwnId {
  output: string;
  /** What the output's text holds of it (default: all of it). */
  pick?: (text: string) => string | undefined;
  /** The terminal's variable that names one too. */
  variable: string;
  /** What it names: `Key Vault`. */
  what: string;
  /** True for a command that changes something with it. */
  change?: boolean;
  engine?: IacEngine | undefined;
}

/**
 * An id of the environment's own resources, from its infrastructure's outputs. A variable that
 * names another resource is said in one line, never used. Without the output the variable stands
 * in, which is said too, as it may be another environment's.
 * @throws OpsCrewError `PHASE_PRECONDITION` when a change needs outputs that can't be read.
 */
export async function readOwnId(
  deps: AddressDeps & Pick<PhaseDeps, "reporter">,
  plan: Pick<DeployPlan, "infra">,
  id: OwnId,
): Promise<string | undefined> {
  const { variable, what, pick = (text: string) => text } = id;
  const { environment } = deps.paths;
  let values: Record<string, unknown> | undefined;
  try {
    values = await readOutputs(deps, plan, id.engine);
  } catch (error) {
    if (id.change === true) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        deps.redactor.redact(
          `OpsCrew could not read ${environment}'s own ${what} from its infrastructure: ${errorText(error).replace(/\.$/, "")}. Nothing was changed.`,
        ),
        {
          hint: `Install OpenTofu or Terraform on this computer if it isn't here, then run the command again. OpsCrew doesn't use ${variable} from this terminal for a change, as it may name another environment's.`,
        },
      );
    }
  }
  const text = firstText(values, [id.output]);
  const own = text === undefined ? undefined : pick(text);
  const given = deps.env[variable]?.trim() || undefined;
  const plain = (value: string) => value.replace(/\/+$/, "").toLowerCase();
  if (given !== undefined && own === undefined) {
    deps.reporter.info(
      `OpsCrew could not read ${environment}'s own ${what} from its infrastructure, so it uses ${variable} from this terminal: ${given}`,
    );
  } else if (given !== undefined && own !== undefined && plain(given) !== plain(own)) {
    deps.reporter.info(
      `${variable} names ${given} in this terminal, but ${environment}'s own ${what} is ${own}: OpsCrew uses its own.`,
    );
  }
  return own ?? given;
}

/**
 * The URL that checks the app at `address`: a URL as it is, an IP over plain HTTP, a host name
 * over `scheme` (HTTP for a load balancer whose certificate is for the domain only).
 */
export function addressUrl(address: string, healthPath: string, scheme: "http" | "https"): string {
  if (/^[a-z]+:\/\//i.test(address)) return `${address.replace(/\/+$/, "")}${healthPath}`;
  const host = isIP(address) === 6 ? `[${address}]` : address;
  return `${isIP(address) === 0 ? scheme : "http"}://${host}${healthPath}`;
}
