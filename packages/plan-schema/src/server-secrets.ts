/**
 * Deploy secrets that stay on the app's own server (`environment.secrets: server`, feature 122,
 * FR-12202): the one place that decides whether a plan may keep them there. `DeployPlanSchema` asks
 * it, so every command that reads, renders or writes such a plan does.
 */
import { orText } from "@opscrew/core";
import { CICD_HOSTS, CICD_PROVIDERS, type CicdProvider } from "./cicd-hosts";
import { isClientExposedEnvName, onOneServer } from "./enums";

/** What {@link serverSecretsRefusals} reads of a plan (a parsed one or one inside its refinement). */
export interface ServerSecretsFields {
  readonly environment?:
    | {
        readonly deploySource: { readonly from: string; readonly source?: string };
        readonly runner: string;
        readonly previews?: unknown;
      }
    | undefined;
  readonly cicd: { readonly provider: CicdProvider };
  readonly target: { readonly provider: string; readonly swarm?: boolean | undefined };
  readonly app: {
    readonly env: readonly {
      readonly name: string;
      readonly secret: boolean;
      readonly buildSecret?: boolean | undefined;
    }[];
  };
  readonly servers?: readonly unknown[] | undefined;
  readonly scaling?: { readonly pool?: unknown } | undefined;
  readonly dataEncryption?: unknown;
}

const KEEP_AT_HOST = "remove environment.secrets to keep the secrets at the Git host";

/**
 * Why the deploy secrets of `plan`'s environment can't stay on the app's server, each with the way
 * out, as messages for `environment.secrets`; none when they can.
 */
export function serverSecretsRefusals(plan: ServerSecretsFields): string[] {
  const reasons: string[] = [];
  const { environment, target } = plan;
  const host = CICD_HOSTS[plan.cicd.provider];
  if (!onOneServer(target.provider) || target.swarm === true) {
    reasons.push(
      `can't be "server" on this target: only an app that OpsCrew deploys with Docker Compose or LinuxGSM to one server has a folder there that its deploy job reads; choose a cloud server or your own server, or ${KEEP_AT_HOST}`,
    );
  } else if (!host.serverRunner) {
    const able = CICD_PROVIDERS.filter((id) => CICD_HOSTS[id].serverRunner).map((id) => `"${id}"`);
    reasons.push(
      `can't be "server" with cicd.provider "${plan.cicd.provider}": OpsCrew can't install a runner of ${host.platform} on the app's server, and only a job that runs there can read the secrets; use cicd.provider ${orText(able)}, or ${KEEP_AT_HOST}`,
    );
  } else if (environment?.runner !== "server") {
    reasons.push(
      'can\'t be "server" unless the deploy job runs on the app\'s server, where the secrets are: set environment.runner to "server" (`opscrew env set <environment> --runner server --secrets server`), or remove environment.secrets',
    );
  }
  if ((plan.servers?.length ?? 0) > 0) {
    reasons.push(
      `can't be "server" with extra servers (servers): the deploy key that reaches them would stay at the Git host; move their services to the app's server and remove servers, or ${KEEP_AT_HOST}`,
    );
  }
  if (plan.scaling?.pool !== undefined) {
    reasons.push(
      `can't be "server" with copies on servers OpsCrew creates (scaling.pool): the deploy key that reaches them would stay at the Git host; remove scaling.pool and its poolMode: "on-demand", or ${KEEP_AT_HOST}`,
    );
  }
  if (plan.dataEncryption !== undefined) {
    reasons.push(
      `can't be "server" with encrypted data (dataEncryption): its key would be on the disk it encrypts; turn the encryption off first, or ${KEEP_AT_HOST}`,
    );
  }
  const built = plan.app.env.filter(
    (v) => v.secret && (v.buildSecret === true || isClientExposedEnvName(v.name)),
  );
  if (built.length > 0) {
    const names = built.map((v) => v.name).join(", ");
    reasons.push(
      `can't be "server" while the image's build reads a secret (${names}): the Git host's own machines build the image, so the host would keep it; mark it secret: false if anyone may read it, take it out of the build, or ${KEEP_AT_HOST}`,
    );
  }
  if (environment?.previews !== undefined) {
    reasons.push(
      `can't be "server" in a preview environment: each pull request's job runs at the Git host and needs its secrets there; remove environment.secrets`,
    );
  }
  if (environment?.deploySource.from === "promote") {
    reasons.push(
      `can't be "server" in an environment promoted from another one (${environment.deploySource.source}): a promotion starts from the Git host's own secrets; deploy it from a branch first (\`opscrew env set <environment> --from main\`), or remove environment.secrets`,
    );
  }
  return reasons;
}

/** True when the deploy secrets of `plan`'s environment are on the app's own server. */
export function secretsOnServer(plan: {
  readonly environment?: { readonly secrets?: string | undefined } | undefined;
}): boolean {
  return plan.environment?.secrets === "server";
}
