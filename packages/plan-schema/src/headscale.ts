/**
 * Self-hosted Headscale coordinator (`plan.headscale`, feature 056 PR 2 / T5609): optional
 * hardened Headscale instance (BSD-3-Clause, pinned release) provisioned on the app's server
 * behind OpsCrew's shared reverse proxy (`opscrew-edge`), with SQLite WAL storage, tracked pinned
 * version, and enforced sequential minor-version upgrades.
 */
import { z } from "zod";
import { FqdnSchema } from "./enums";

/** Default container memory limit for self-hosted Headscale, in MB. */
export const HEADSCALE_MEMORY_DEFAULT_MB = 256;

/** Default MagicDNS base domain inside a self-hosted Headscale tailnet. */
export const HEADSCALE_DEFAULT_BASE_DOMAIN = "mesh.internal";

/** Default admin user placed in `group:opscrew-admins` in the initial Headscale ACL policy. */
export const HEADSCALE_DEFAULT_ADMIN_USER = "admin@";

/** Strict pinned semver (`major.minor.patch`, never `latest` or floating tags). */
export const HeadscaleVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/, {
  message: "must be a pinned version such as `0.29.8`, not a floating tag such as `latest`",
});

/** Headscale user entry placed in `group:opscrew-admins` (never an unsupported `autogroup:*`). */
export const HeadscaleAdminUserSchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]*$/, {
    message:
      'must be a Headscale user identifier such as "admin@" or "alice@example.com" (never an autogroup)',
  });

/**
 * Self-hosted Headscale coordinator settings (`plan.headscale`). Never holds secrets: the
 * coordinator's Noise private key and SQLite database stay solely inside the container's persistent
 * Docker volume on the server, and pre-auth keys are minted by the operator when joining nodes.
 */
export const HeadscaleSchema = z.strictObject({
  enabled: z.boolean().default(false),
  /** Pinned Headscale release version (e.g. `0.29.8`; sequential minor upgrades enforced). */
  version: HeadscaleVersionSchema,
  /** Public HTTPS hostname served through the server's reverse proxy (e.g. `hs.example.com`). */
  hostname: FqdnSchema,
  /** MagicDNS base domain inside the tailnet (default `mesh.internal`). */
  baseDomain: FqdnSchema.default(HEADSCALE_DEFAULT_BASE_DOMAIN),
  /** Headscale admin users placed in `group:opscrew-admins` (default `["admin@"]`). */
  adminUsers: z
    .array(HeadscaleAdminUserSchema)
    .min(1, { message: "must list at least one Headscale admin user (for example admin@)" })
    .max(32)
    .default(() => [HEADSCALE_DEFAULT_ADMIN_USER]),
  /** Container memory limit in MB (default 256). */
  memoryMb: z.int().min(64).max(4096).default(HEADSCALE_MEMORY_DEFAULT_MB),
});
export type HeadscaleSettings = z.output<typeof HeadscaleSchema>;

/** The plan's self-hosted Headscale coordinator settings when enabled, else `undefined`. */
export function headscaleOf(plan: {
  readonly headscale?: HeadscaleSettings | undefined;
}): HeadscaleSettings | undefined {
  return plan.headscale?.enabled === true ? plan.headscale : undefined;
}

/** Parsed major.minor.patch tuple for a pinned Headscale release. */
export interface HeadscaleSemver {
  major: number;
  minor: number;
  patch: number;
  normalized: string;
}

/** Parses a pinned Headscale version (`0.29.8` or `v0.29.8`), or returns `undefined` if invalid. */
export function parseHeadscaleVersion(raw: string): HeadscaleSemver | undefined {
  const normalized = raw.trim().replace(/^v/, "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(normalized);
  if (match === null) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    normalized,
  };
}

/** Result of validating a Headscale version transition against sequential minor-version rules. */
export type HeadscaleUpgradeCheck =
  | {
      allowed: true;
      kind: "same" | "patch" | "minor";
      from: string;
      to: string;
    }
  | {
      allowed: false;
      reason: string;
      nextMinor?: string;
      from: string;
      to: string;
    };

/**
 * Enforces Headscale's official upgrade rule: upgrades may move within the same minor line
 * (`0.29.6` -> `0.29.8`) or advance by exactly one minor version (`0.28.x` -> `0.29.x`), never
 * skip a minor release (`0.28.x` -> `0.30.x`) and never downgrade (SQLite migrations are
 * forward-only).
 */
export function checkHeadscaleUpgrade(
  fromVersion: string,
  toVersion: string,
): HeadscaleUpgradeCheck {
  const from = parseHeadscaleVersion(fromVersion);
  const to = parseHeadscaleVersion(toVersion);
  if (from === undefined || to === undefined) {
    return {
      allowed: false,
      from: fromVersion,
      to: toVersion,
      reason: `Headscale versions must be pinned major.minor.patch releases (got "${fromVersion}" -> "${toVersion}").`,
    };
  }
  if (from.major === to.major && from.minor === to.minor) {
    if (to.patch === from.patch) {
      return { allowed: true, kind: "same", from: from.normalized, to: to.normalized };
    }
    if (to.patch > from.patch) {
      return { allowed: true, kind: "patch", from: from.normalized, to: to.normalized };
    }
    return {
      allowed: false,
      from: from.normalized,
      to: to.normalized,
      reason: `Downgrading Headscale from ${from.normalized} to ${to.normalized} is refused because Headscale database migrations are forward-only; restore a pre-upgrade SQLite backup instead.`,
    };
  }
  if (to.major < from.major || (to.major === from.major && to.minor < from.minor)) {
    return {
      allowed: false,
      from: from.normalized,
      to: to.normalized,
      reason: `Downgrading Headscale from ${from.normalized} to ${to.normalized} is refused because Headscale database migrations are forward-only; restore a pre-upgrade SQLite backup instead.`,
    };
  }
  if (to.major === from.major && to.minor === from.minor + 1) {
    return { allowed: true, kind: "minor", from: from.normalized, to: to.normalized };
  }
  if (to.major === from.major && to.minor > from.minor + 1) {
    const nextMinor = `${from.major}.${from.minor + 1}.x`;
    return {
      allowed: false,
      from: from.normalized,
      to: to.normalized,
      nextMinor,
      reason: `Headscale does not support skipping minor versions (${from.normalized} -> ${to.normalized}). Upgrade one minor release at a time: move to ${nextMinor} first, back up the SQLite database, verify health, then continue.`,
    };
  }
  return {
    allowed: false,
    from: from.normalized,
    to: to.normalized,
    reason: `Upgrading Headscale across major versions (${from.normalized} -> ${to.normalized}) cannot skip intermediate minor releases; upgrade sequentially after backing up the SQLite database.`,
  };
}
