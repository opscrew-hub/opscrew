/**
 * Guards unsafe one-step public admin page transitions during `opscrew provision` (feature 120
 * wave 2, B4): changing a public admin page's gate (e.g. Cloudflare Access -> `allowedCidrs`) or
 * its hostname in one step would remove Cloudflare Access before the server's edge site receives
 * the new address allowlist or hostname, leaving the page open if the deploy waits or fails.
 *
 * Step 1 (`opscrew provision` with `public` removed) records `deployment.publicAdminPages: []` so
 * step 2 never falsely falls back to stale `HEAD:<planFile>` (Round-2 L2); operators must still
 * let step 1's deploy workflow finish removing the old edge site before running step 2.
 */
import { OpsCrewError } from "@opscrew/core";
import {
  type AdminPortGate,
  type DeployPlan,
  type ProvisionedPublicAdminPage,
  ProvisionedPublicAdminPageSchema,
  publicAdminPortsOf,
} from "@opscrew/plan-schema";
import { parse as parseYaml } from "yaml";
import type { PhaseDeps } from "../context";
import { planFile } from "../runners/words";
import { hasDeployment } from "../shared";

/** Summarizes `plan`'s current public admin pages as recorded in `deployment.publicAdminPages`. */
export function provisionedPublicAdminPagesOf(plan: DeployPlan): ProvisionedPublicAdminPage[] {
  return publicAdminPortsOf(plan).map((page) => ({
    name: page.name,
    hostname: page.public.hostname,
    gate:
      page.public.cloudflareAccess !== undefined
        ? ("cloudflare-access" as const)
        : ("allowed-cidrs" as const),
  }));
}

function gateLabel(gate: AdminPortGate): string {
  return gate === "cloudflare-access" ? "Cloudflare Access" : "an IP allowlist (allowedCidrs)";
}

/** Reads public admin pages from a raw YAML `plan.yaml` string (`HEAD:<planFile>` fallback). */
function parsePublicAdminPagesFromPlanYaml(text: string): ProvisionedPublicAdminPage[] {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch {
    return [];
  }
  if (raw === null || typeof raw !== "object" || !("adminPorts" in raw)) return [];
  const entries = (raw as { adminPorts?: unknown }).adminPorts;
  if (!Array.isArray(entries)) return [];
  const pages: ProvisionedPublicAdminPage[] = [];
  for (const entry of entries) {
    if (entry === null || typeof entry !== "object") continue;
    const { name, public: pub } = entry as { name?: unknown; public?: unknown };
    if (pub === null || pub === undefined || typeof pub !== "object") continue;
    const { hostname, cloudflareAccess, allowedCidrs } = pub as {
      hostname?: unknown;
      cloudflareAccess?: unknown;
      allowedCidrs?: unknown;
    };
    const gate: AdminPortGate | undefined =
      cloudflareAccess !== undefined
        ? "cloudflare-access"
        : allowedCidrs !== undefined
          ? "allowed-cidrs"
          : undefined;
    if (gate === undefined) continue;
    const parsed = ProvisionedPublicAdminPageSchema.safeParse({ name, hostname, gate });
    if (parsed.success) pages.push(parsed.data);
  }
  return pages;
}

/**
 * Loads the last provisioned public admin pages: prefers `plan.deployment.publicAdminPages`
 * (written on every successful provision, so committing an edited `plan.yaml` never bypasses the
 * check) and falls back to `HEAD:<planFile>` for plans provisioned before the field was recorded.
 */
async function lastProvisionedPublicAdminPages(
  deps: Pick<PhaseDeps, "paths"> & { runner?: Pick<PhaseDeps["runner"], "run"> | undefined },
  plan: DeployPlan,
): Promise<readonly ProvisionedPublicAdminPage[]> {
  if (plan.deployment.publicAdminPages !== undefined) {
    return plan.deployment.publicAdminPages;
  }
  if (!hasDeployment(plan) || deps.runner === undefined) return [];
  try {
    const res = await deps.runner.run("git", ["show", `HEAD:${planFile(plan)}`], {
      cwd: deps.paths.root,
    });
    if (res.exitCode !== 0) return [];
    return parsePublicAdminPagesFromPlanYaml(res.stdout);
  } catch {
    return [];
  }
}

/**
 * Refuses (`PHASE_PRECONDITION`, before any infrastructure or host change) when `plan` changes a
 * previously provisioned public admin page's gate (`cloudflareAccess` <-> `allowedCidrs`) or its
 * hostname in one step (feature 120 wave 2, B4).
 */
export async function requireSafeAdminPageTransition(
  deps: Pick<PhaseDeps, "paths"> & { runner?: Pick<PhaseDeps["runner"], "run"> | undefined },
  plan: DeployPlan,
  command: string,
): Promise<void> {
  const current = provisionedPublicAdminPagesOf(plan);
  if (current.length === 0) return;
  const previous = await lastProvisionedPublicAdminPages(deps, plan);
  if (previous.length === 0) return;

  const file = planFile(plan);
  const byName = new Map(previous.map((page) => [page.name, page]));
  const byHost = new Map(previous.map((page) => [page.hostname.toLowerCase(), page]));

  for (const page of current) {
    const prevByName = byName.get(page.name);
    if (prevByName !== undefined) {
      if (prevByName.gate !== page.gate) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `${file} changes public admin page "${page.name}" (${page.hostname}) from ${gateLabel(prevByName.gate)} to ${gateLabel(page.gate)} in one step, which can leave the page open to everyone between provision and deploy. Nothing was changed.`,
          {
            hint: `Remove \`public\` from "${page.name}" in ${file}, run \`${command}\` and let the deploy finish, then add \`public\` back with ${gateLabel(page.gate)} and run \`${command}\` again.`,
          },
        );
      }
      if (prevByName.hostname.toLowerCase() !== page.hostname.toLowerCase()) {
        throw new OpsCrewError(
          "PHASE_PRECONDITION",
          `${file} changes the hostname of public admin page "${page.name}" from ${prevByName.hostname} to ${page.hostname} in one step, which can leave the page misrouted or unprotected between provision and deploy. Nothing was changed.`,
          {
            hint: `Remove \`public\` from "${page.name}" in ${file}, run \`${command}\` and let the deploy finish, then add \`public\` back with hostname ${page.hostname} and run \`${command}\` again.`,
          },
        );
      }
      continue;
    }
    const prevByHost = byHost.get(page.hostname.toLowerCase());
    if (prevByHost !== undefined && prevByHost.gate !== page.gate) {
      throw new OpsCrewError(
        "PHASE_PRECONDITION",
        `${file} changes the gate on ${page.hostname} (previously admin page "${prevByHost.name}", now "${page.name}") from ${gateLabel(prevByHost.gate)} to ${gateLabel(page.gate)} in one step, which can leave the page open to everyone between provision and deploy. Nothing was changed.`,
        {
          hint: `Remove \`public\` from "${page.name}" in ${file}, run \`${command}\` and let the deploy finish, then add \`public\` back with ${gateLabel(page.gate)} and run \`${command}\` again.`,
        },
      );
    }
  }
}
