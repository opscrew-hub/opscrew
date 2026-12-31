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
import { behindLogin, discard, visit } from "./access";
import { chooseEngine } from "./engine";
import { provisionCommand } from "./managed-cloud";

/** How long {@link endpointCheck} waits: an app scaled to zero starts first. */
const ENDPOINT_TIMEOUT_MS = 120_000;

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

/**
 * Verify's check of the app at `url`, an address a managed cloud gave it or its domain: any status
 * below 400. Where Cloudflare Access's login page answers (`login`), nobody asked the app.
 */
export async function endpointCheck(
  deps: Pick<PhaseDeps, "fetch" | "redactor">,
  id: string,
  url: string,
): Promise<{ id: string; ok: boolean; detail: string; login?: true }> {
  try {
    const { response, login } = await visit(deps.fetch, url, {
      follow: true,
      timeoutMs: ENDPOINT_TIMEOUT_MS,
    });
    await discard(response);
    if (login !== undefined) return { id, ok: true, detail: behindLogin(login), login: true };
    const ok = response.status >= 200 && response.status < 400;
    return { id, ok, detail: `${url} responded HTTP ${response.status}` };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { id, ok: false, detail: deps.redactor.redact(`${url} probe failed: ${why}`) };
  }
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
  /** The one the environment's plan names, for a command that only reads. */
  planned?: string | undefined;
  /** True for a command that changes something with it. */
  change?: boolean;
  engine?: IacEngine | undefined;
}

/**
 * An id of the environment's own resources, from its infrastructure's outputs. A variable that
 * names another resource is said in one line, never used. Without the output a command that only
 * reads uses the plan's, else the variable's, which is said too, as it may be another
 * environment's.
 * @throws OpsCrewError `PHASE_PRECONDITION` for a change when the outputs can't be read or don't
 *   hold the id, as after a first provision that stopped partway.
 */
export async function readOwnId(
  deps: AddressDeps & Pick<PhaseDeps, "reporter">,
  plan: Pick<DeployPlan, "infra">,
  id: OwnId & { change: true },
): Promise<string>;
export async function readOwnId(
  deps: AddressDeps & Pick<PhaseDeps, "reporter">,
  plan: Pick<DeployPlan, "infra">,
  id: OwnId,
): Promise<string | undefined>;
export async function readOwnId(
  deps: AddressDeps & Pick<PhaseDeps, "reporter">,
  plan: Pick<DeployPlan, "infra">,
  id: OwnId,
): Promise<string | undefined> {
  const { variable, what, planned, pick = (text: string) => text } = id;
  const { environment } = deps.paths;
  const notForChange = `OpsCrew doesn't use ${variable} from this terminal for a change, as it may name another environment's.`;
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
          hint: `Install OpenTofu or Terraform on this computer if it isn't here, then run the command again. ${notForChange}`,
        },
      );
    }
  }
  const text = firstText(values, [id.output]);
  const own = text === undefined ? undefined : pick(text);
  if (own === undefined && id.change === true) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `${environment}'s infrastructure doesn't name its own ${what} yet, as after a provision that stopped partway. Nothing was changed.`,
      { hint: `Finish \`${await provisionCommand(deps)}\` first. ${notForChange}` },
    );
  }
  const given = deps.env[variable]?.trim() || undefined;
  const plain = (value: string) => value.replace(/\/+$/, "").toLowerCase();
  const known = own ?? planned;
  if (given !== undefined && known === undefined) {
    deps.reporter.info(
      `OpsCrew could not read ${environment}'s own ${what} from its infrastructure, so it uses ${variable} from this terminal: ${given}`,
    );
  } else if (given !== undefined && known !== undefined && plain(given) !== plain(known)) {
    deps.reporter.info(
      own === undefined
        ? `${variable} names ${given} in this terminal, but ${environment}'s plan names ${known}: OpsCrew uses the plan's.`
        : `${variable} names ${given} in this terminal, but ${environment}'s own ${what} is ${known}: OpsCrew uses its own.`,
    );
  }
  return known ?? given;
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
