/**
 * What the deploy to the app's own server reads: its env files and every other value, by the name its
 * step has each one under. One list for the `env:` lines at the Git host and for the store on the app's
 * server (`secret-store.ts`), so neither can miss what the other has.
 */
import {
  APP_SERVER,
  type DeployPlan,
  hasPublicAdminPorts,
  linuxGsmOf,
  releasedByUser,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { isBuildValue } from "../docker/stacks";
import { caddyDnsModule } from "../edge";
import { usesSharedOriginHeader } from "../predicates";
import type { RuntimeContext } from "../runtime";
import { hasSupportingServices } from "../runtime/linuxgsm";
import { tunnelMode } from "../tunnel";
import { AGENT_VALUES } from "./agent";
import { createdEnvFiles } from "./created";
import { appEnvFiles, type EnvFile, serviceEnvFiles } from "./env-files";
import { gameAgentUploadValues, nativeGameAgentValues } from "./game-agent";
import type { DeployValue } from "./secret-store";
import { DEPLOY_SECRETS } from "./shared";
import { OFFSITE_ENV_FILE, OFFSITE_ENV_SECRET } from "./snapshot-script";
import { snapshotParts } from "./snapshots";

/**
 * The off-server copy's env file on `server` ({@link OFFSITE_ENV_FILE}, the bucket's key for its
 * `snapshot.sh offsite`) with its deploy secret, when `snapshots.offsite` is on and the server
 * holds data; none otherwise.
 */
export function offsiteEnvFiles(plan: DeployPlan, server: string): EnvFile[] {
  if (snapshotOffsiteOf(plan) === undefined || snapshotParts(plan, server).length === 0) return [];
  return [{ file: OFFSITE_ENV_FILE, secret: OFFSITE_ENV_SECRET }];
}

/** Each env file's secret, under its own name. */
export function envFileValues(envFiles: readonly EnvFile[]): DeployValue[] {
  return envFiles.map((env) => ({ name: env.secret }));
}

/** The env files the upload writes in the app's folder on its server; each extra server's has its own step. */
export function uploadEnvFiles(plan: DeployPlan): EnvFile[] {
  return [
    ...appEnvFiles(plan),
    ...serviceEnvFiles(servicesOn(plan, APP_SERVER)),
    ...offsiteEnvFiles(plan, APP_SERVER),
    ...createdEnvFiles(plan),
  ];
}

/** What the upload step reads: the env files' secrets, the agents' and the edge's. */
export function uploadValues(plan: DeployPlan, ctx: RuntimeContext): DeployValue[] {
  const tunnel = tunnelMode(plan);
  const edge = [
    ...(usesSharedOriginHeader(plan) && !tunnel ? [DEPLOY_SECRETS.edgeOriginToken] : []),
    ...(caddyDnsModule(plan) === "github.com/caddy-dns/cloudflare"
      ? [DEPLOY_SECRETS.cloudflareDnsToken]
      : []),
    ...(plan.security.basicAuth !== undefined ? [DEPLOY_SECRETS.basicAuth] : []),
  ];
  return [
    ...envFileValues(uploadEnvFiles(plan)),
    // Behind a tunnel the server has no public origin, so no origin certificate (FR-1409).
    ...(ctx.originTls !== undefined && !tunnel ? [{ name: DEPLOY_SECRETS.originTls }] : []),
    ...(ctx.serverAgent === "on" ? AGENT_VALUES : []),
    ...gameAgentUploadValues(plan),
    ...edge.map((name) => ({ name })),
  ];
}

/** Whether a native game's deploy uploads files, for what runs in Compose beside it or its edge. */
export function nativeGameUploads(plan: DeployPlan, ctx: RuntimeContext): boolean {
  return hasSupportingServices(plan) || ctx.serverAgent === "on" || hasPublicAdminPorts(plan);
}

/**
 * The values the plan's deploy reads from the store on the app's server (`environment.secrets: server`,
 * feature 122), by their names there: everything but the `optional` ones has to be in it, an empty value
 * too, or the deploy stops before it changes anything.
 */
export function storedDeployValues(plan: DeployPlan, ctx: RuntimeContext): DeployValue[] {
  return [...deployJobValues(plan, ctx), ...releaseBuildValues(plan)];
}

/**
 * The build's secret values, which only the build of a release on the server reads (feature 123):
 * with a pipeline they are at the Git host, whose machines build. None without such a value.
 */
export function releaseBuildValues(plan: DeployPlan): DeployValue[] {
  const secret = plan.app.env.some((value) => value.secret && isBuildValue(value));
  return releasedByUser(plan) && secret ? [{ name: DEPLOY_SECRETS.buildSecrets }] : [];
}

/** {@link storedDeployValues} without what only a build reads. */
export function deployJobValues(plan: DeployPlan, ctx: RuntimeContext): DeployValue[] {
  const uploads = linuxGsmOf(plan) === undefined || nativeGameUploads(plan, ctx);
  return [...(uploads ? uploadValues(plan, ctx) : []), ...nativeGameAgentValues(plan)];
}
