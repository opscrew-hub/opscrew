/**
 * What the engine needs of the environment for an app on MongoDB Atlas (feature 114): its
 * infrastructure files ask for the organization in `var.atlas_org_id`, which has no default, so any
 * plan or apply of them without it stops. Provision, destroy and drift take their environment from
 * here, whichever of their steps runs the engine.
 */
import { OpsCrewError } from "@opscrew/core";
import type { PhaseDeps } from "../context";

const NAMES = {
  id: "MONGODB_ATLAS_CLIENT_ID",
  secret: "MONGODB_ATLAS_CLIENT_SECRET",
  org: "MONGODB_ATLAS_ORG_ID",
  variable: "TF_VAR_atlas_org_id",
} as const;

/** `deps` whose environment has Atlas's organization as the variable the files ask for. */
export function withAtlasOrg(deps: PhaseDeps): PhaseDeps {
  const secret = deps.env[NAMES.secret]?.trim();
  if (secret) deps.redactor.addLiteral(secret, NAMES.secret);
  const org = deps.env[NAMES.org]?.trim();
  return !org || deps.env[NAMES.variable]?.trim()
    ? deps
    : { ...deps, env: { ...deps.env, [NAMES.variable]: org } };
}

/**
 * Stops before anything is planned while a variable that Atlas needs isn't set; `deps` are those of
 * {@link withAtlasOrg}, `again` the command to run then.
 * @throws OpsCrewError `CREDENTIALS_INVALID`; nothing changed.
 */
export function requireAtlasAccess(deps: Pick<PhaseDeps, "env">, again: string): void {
  const has = (name: string) => (deps.env[name]?.trim() ?? "") !== "";
  const missing = [
    ...[NAMES.id, NAMES.secret].filter((name) => !has(name)),
    ...(has(NAMES.org) || has(NAMES.variable) ? [] : [NAMES.org]),
  ];
  if (missing.length === 0) return;
  throw new OpsCrewError(
    "CREDENTIALS_INVALID",
    `Missing MongoDB Atlas environment variable${missing.length === 1 ? "" : "s"} required before planning: ${missing.join(", ")}. Nothing was changed.`,
    {
      hint: `Create an OAuth 2.0 Service Account in MongoDB Atlas (Organization Access Manager -> Applications -> Service Accounts) with the role Organization Project Creator and export ${NAMES.id}, ${NAMES.secret}, and ${NAMES.org}, then run \`${again}\` again.`,
    },
  );
}
