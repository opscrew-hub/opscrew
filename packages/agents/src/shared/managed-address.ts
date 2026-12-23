/**
 * The address of an app on a managed cloud (AWS, Azure, Google Cloud; issue #86), read from the
 * infrastructure's outputs for `opscrew status` and `opscrew verify`: the load balancer's DNS name,
 * the Container App's host name, the global load balancer's IP or the server's address.
 */
import { stat } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import type { IacEngine } from "@opscrew/contracts";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { chooseEngine } from "./engine";

/**
 * The first of `outputs` that the managed root's state holds as text (the root keeps its state
 * beside its files); `undefined` before the first apply, or when no OpenTofu or Terraform is
 * there to read it: status and verify then go on without the address.
 */
export async function readManagedAddress(
  deps: Pick<PhaseDeps, "paths" | "env" | "runner" | "redactor" | "clock">,
  plan: Pick<DeployPlan, "infra">,
  outputs: readonly string[],
  engine?: IacEngine,
): Promise<string | undefined> {
  const dir = path.resolve(deps.paths.root, plan.infra.dir);
  const state = await stat(path.join(dir, "terraform.tfstate")).catch(() => undefined);
  if (state === undefined || state.size === 0) return undefined;
  let values: Record<string, unknown>;
  try {
    const reader = engine ?? (await chooseEngine(deps, plan.infra.engine));
    values = await reader.output(dir, { env: deps.env });
  } catch {
    return undefined;
  }
  for (const name of outputs) {
    const value = values[name];
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

/**
 * An id of the environment's own resources: `own`, from its infrastructure's outputs, and the
 * terminal's `variable` only without one. A variable that names another resource (`what`, such as
 * `Key Vault`) is said in one line, never used.
 */
export function ownFirst(
  deps: Pick<PhaseDeps, "env" | "reporter" | "paths">,
  own: string | undefined,
  variable: string,
  what: string,
): string | undefined {
  const given = deps.env[variable]?.trim() || undefined;
  if (own === undefined) return given;
  const plain = (value: string) => value.replace(/\/+$/, "").toLowerCase();
  if (given !== undefined && plain(given) !== plain(own)) {
    deps.reporter.info(
      `${variable} names ${given} in this terminal, but ${deps.paths.environment}'s own ${what} is ${own}: OpsCrew uses its own.`,
    );
  }
  return own;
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
