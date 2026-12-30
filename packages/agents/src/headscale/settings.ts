import { normalizeHostName, OpsCrewError } from "@opscrew/core";
import { IMAGES } from "@opscrew/iac-templates";
import {
  checkHeadscaleUpgrade,
  type DeployPlan,
  DeployPlanSchema,
  HEADSCALE_DEFAULT_ADMIN_USER,
  HEADSCALE_DEFAULT_BASE_DOMAIN,
  HEADSCALE_MEMORY_DEFAULT_MB,
  type HeadscaleSettings,
  runsAddons,
} from "@opscrew/plan-schema";
import { pinnedVersion } from "../addons/settings";

/** Pinned Headscale coordinator version shipped by this version of OpsCrew (e.g. `0.29.8`). */
export const HEADSCALE_VERSION = pinnedVersion(IMAGES.headscale.ref);

/** User options for `opscrew addon enable headscale`. */
export interface HeadscaleEnableRequest {
  /** Public HTTPS hostname (e.g. `hs.example.com`, or single label `hs` expanded with `dns.zone`). */
  hostname?: string;
  /** Target pinned Headscale version (e.g. `0.29.8`); sequential minor-version upgrades enforced. */
  version?: string;
  /** MagicDNS base domain inside the tailnet (default `mesh.internal`). */
  baseDomain?: string;
  /** Headscale admin users placed in `group:opscrew-admins` (default `["admin@"]`). */
  adminUsers?: readonly string[];
  /** Container memory limit in MB (default 256). */
  memoryMb?: number;
}

/** Validates that `plan` targets a server OpsCrew can run self-hosted Headscale on. */
export function requireHeadscaleTarget(plan: DeployPlan, command: string): void {
  if (plan.environment?.previews !== undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `Self-hosted Headscale cannot run in a preview environment, so \`${command}\` changes nothing.`,
      { hint: "Run `opscrew addon enable headscale` for a persistent environment such as prod." },
    );
  }
  if (runsAddons(plan.target)) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `Self-hosted Headscale runs only on a cloud server, your own server or a Docker Swarm, and this environment uses ${plan.target.provider}, so \`${command}\` changes nothing.`,
    {
      hint: "Choose a cloud VPS, own-server or Docker Swarm target to provision self-hosted Headscale.",
    },
  );
}

/**
 * Resolves and validates {@link HeadscaleSettings} from the existing plan and user request,
 * enforcing Headscale's sequential minor-version upgrade rule whenever `version` advances.
 */
export function headscaleSettings(
  plan: DeployPlan,
  request: HeadscaleEnableRequest,
): HeadscaleSettings {
  const existing = plan.headscale;
  const rawHost = normalizeHostName(request.hostname ?? existing?.hostname ?? "");
  if (rawHost === "") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "Self-hosted Headscale needs a hostname so OpsCrew can serve it over HTTPS behind the reverse proxy. Nothing was changed.",
      {
        hint: "Pass `--hostname hs.example.com` (or `--hostname hs` when your domain is on Cloudflare).",
      },
    );
  }
  const zone = plan.dns.zone;
  const hostname = rawHost.includes(".") || zone === undefined ? rawHost : `${rawHost}.${zone}`;

  const requestedVersion = request.version?.trim().replace(/^v/, "");
  const version =
    requestedVersion !== undefined && requestedVersion !== ""
      ? requestedVersion
      : (existing?.version ?? HEADSCALE_VERSION);

  if (existing?.enabled === true && existing.version !== version) {
    const check = checkHeadscaleUpgrade(existing.version, version);
    if (!check.allowed) {
      throw new OpsCrewError("INVALID_INPUT", `${check.reason} Nothing was changed.`, {
        hint:
          check.nextMinor !== undefined
            ? `Upgrade sequentially to ${check.nextMinor} first using \`--headscale-version\`, verify health, then upgrade again.`
            : "Restore your pre-upgrade SQLite backup if you need to return to an earlier Headscale release.",
      });
    }
  }

  const baseDomain = normalizeHostName(
    request.baseDomain ?? existing?.baseDomain ?? HEADSCALE_DEFAULT_BASE_DOMAIN,
  );
  const adminUsers =
    request.adminUsers !== undefined && request.adminUsers.length > 0
      ? [...request.adminUsers]
      : [...(existing?.adminUsers ?? [HEADSCALE_DEFAULT_ADMIN_USER])];

  return {
    enabled: true,
    version,
    hostname,
    baseDomain,
    adminUsers,
    memoryMb: request.memoryMb ?? existing?.memoryMb ?? HEADSCALE_MEMORY_DEFAULT_MB,
  };
}

/**
 * Returns `plan` with `plan.headscale` replaced (or removed when `settings` is `undefined`),
 * validated against `DeployPlanSchema`. Throws `INVALID_INPUT` with plain-English remediation.
 */
export function withHeadscale(
  plan: DeployPlan,
  settings: HeadscaleSettings | undefined,
): DeployPlan {
  const { headscale: _old, ...rest } = plan;
  const candidate = settings === undefined ? rest : { ...rest, headscale: settings };
  const parsed = DeployPlanSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "headscale";
    throw new OpsCrewError(
      "INVALID_INPUT",
      `OpsCrew cannot use these self-hosted Headscale settings: ${path} ${issue?.message ?? "is not valid"}. Nothing was changed.`,
      { hint: "Fix the setting named above and run the command again." },
    );
  }
  return parsed.data;
}
