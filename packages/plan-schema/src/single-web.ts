/**
 * `app.single` (#623): the app's web process must never run twice, also not for the moment a new
 * version takes over. It is to the web process what `single` is to a worker: the plan rules here
 * refuse whatever starts a second one beside the first, and each target stops the old version
 * before the new one starts.
 */
import { z } from "zod";
import { isManagedCloudProvider } from "./enums";
import { targetName } from "./placement";

/** `app.single`: only ever `true`; an app whose web process may run twice leaves it out. */
export const SingleWebSchema = z
  .literal(true)
  .describe(
    "Never two containers of the web process at once: each deploy stops the old version before the new one starts, and more copies, autoscaling and a canary are refused.",
  );

/** What the rules of `app.single` read of a plan. */
export interface SingleWebPlanFields {
  readonly app: {
    readonly single?: true | undefined;
    readonly healthCheck?: unknown;
    readonly servers?: readonly string[] | undefined;
  };
  readonly target: { readonly provider: string; readonly compute?: string | undefined };
  readonly deploy: { readonly strategy: string };
  readonly scaling?:
    | {
        readonly loadBalancer?: unknown;
        readonly canary?: { readonly enabled: boolean } | undefined;
        readonly autoscale?: unknown;
      }
    | undefined;
}

/** The one managed-cloud compute per provider that stops the old web container before the new one starts. */
const SINGLE_WEB_MANAGED_COMPUTES: Readonly<Record<string, string>> = {
  aws: "ec2-compose",
  azure: "vm-compose",
  gcp: "compute-engine",
};

/** Friendly names for known managed-cloud computes that can run two web copies at once. */
const OVERLAPPING_COMPUTE_NAMES: Readonly<Record<string, string>> = {
  "ecs-fargate": "Amazon ECS",
  "ecs-ec2": "Amazon ECS",
  "lambda-web": "AWS Lambda",
  "lambda-event": "AWS Lambda",
  "lightsail-containers": "Amazon Lightsail",
  "container-apps": "Azure Container Apps",
  "app-service": "Azure App Service",
  "cloud-run": "Cloud Run",
};

/** Why a target can't run an app with `app.single`, and what to choose instead. */
export interface SingleWebRefusal {
  /** Follows a subject such as "app.single". */
  readonly why: string;
  readonly fix: string;
}

/**
 * Why `target` can't keep the promise of `app.single`; `undefined` where it can: on every server,
 * in Portainer and on this computer.
 */
export function singleWebRefusal(
  target: SingleWebPlanFields["target"],
): SingleWebRefusal | undefined {
  const { provider, compute } = target;
  if (isManagedCloudProvider(provider)) {
    const server = SINGLE_WEB_MANAGED_COMPUTES[provider];
    if (server !== undefined && compute === server) return undefined;
    const place =
      (compute === undefined ? undefined : OVERLAPPING_COMPUTE_NAMES[compute]) ??
      (compute === undefined ? targetName(provider) : `${targetName(provider)} (${compute})`);
    return {
      why: `is refused on ${place}: it can start a new copy of the web process beside the old one, in a deploy or on its own`,
      fix:
        server === undefined
          ? "choose a server OpsCrew creates, your own server or a Portainer"
          : `choose a server, which stops the old one first, with \`opscrew design --set compute=${server}\``,
    };
  }
  if (provider === "hosting") {
    return {
      why: `is refused with ${targetName(provider)}: the host's web server decides how many processes of the app run`,
      fix: "choose a server OpsCrew creates, your own server or a Portainer",
    };
  }
  if (provider === "cloudflare-workers" || provider === "github-pages") {
    return {
      why: `is refused with ${targetName(provider)}: it runs no server process of the app that OpsCrew could hold to one`,
      fix: "choose a server OpsCrew creates, your own server or a Portainer",
    };
  }
  return undefined;
}

/** The plan's rules for `app.single`. Called from `DeployPlanObjectSchema`. */
export function checkSingleWeb(plan: SingleWebPlanFields, ctx: z.RefinementCtx): void {
  if (plan.app.single === undefined) return;
  const issue = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: "custom", path, message });
  if (plan.app.healthCheck !== undefined) {
    issue(
      ["app", "single"],
      "is for an app with a web process, and this one has none (app.healthCheck): its container never runs twice anyway, since each deploy stops the old version first; remove app.single",
    );
    return;
  }
  const refusal = singleWebRefusal(plan.target);
  if (refusal !== undefined) {
    issue(["app", "single"], `${refusal.why}; ${refusal.fix}, or remove app.single`);
    return;
  }
  if (plan.deploy.strategy !== "recreate") {
    issue(
      ["deploy", "strategy"],
      'must be "recreate" when app.single is set: a rolling deploy runs the new version beside the old one, and the web process must never run twice; set deploy.strategy to "recreate", or remove app.single',
    );
  }
  const refused = (path: string[], does: string) =>
    issue(
      path,
      `is refused when app.single is set: ${does}, and the web process must never run twice; remove ${path.join(".")}, or remove app.single`,
    );
  if ((plan.app.servers?.length ?? 0) > 0) {
    refused(["app", "servers"], "it runs more copies of the web process on other servers");
  }
  if (plan.scaling?.loadBalancer !== undefined) {
    refused(["scaling", "loadBalancer"], "it spreads requests over several web processes");
  }
  if (plan.scaling?.canary?.enabled === true) {
    refused(["scaling", "canary"], "a canary runs a new version beside the current one");
  }
  if (plan.scaling?.autoscale !== undefined) {
    refused(["scaling", "autoscale"], "it starts more copies of the web process");
  }
}
