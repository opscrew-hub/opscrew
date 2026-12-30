/**
 * What OpsCrew sets up for previews on the user's own Docker Swarm (`previews/swarm.ts`, feature
 * 113), rendered one way for `opscrew provision`, `opscrew render` and `opscrew drift`: the recipe
 * on the manager, the workflow, and the code of the wildcard record.
 */
import {
  SWARM_PREVIEW_HELPER_PATH,
  type SwarmPreviewsHostFacts,
} from "@opscrew/connector-ssh-host";
import { sha256Hex } from "@opscrew/core";
import {
  type RenderedFile,
  type RenderedSwarmPreviewRecipe,
  renderInfra,
  renderSwarmPreviewRecipe,
  renderSwarmPreviewWorkflow,
} from "@opscrew/iac-templates";
import { type DeployPlan, ghcrImageFor } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { OwnSwarmPin } from "../own/swarm";
import type { CloudflareSetup } from "../provision/credentials";
import type { ProvisionServices } from "../provision/types";
import type { OwnServerConnection } from "../shared/server-record";
import type { PreviewEnvironment } from "./setup";

/** Where the previews run and who asks for them. */
export interface OwnSwarmPreviewsPlace {
  github: { owner: string; repo: string };
  login: Pick<OwnServerConnection, "user" | "port">;
}

/** The workflow of the previews of `plan`, which asks over the recorded login. */
export function ownSwarmPreviewWorkflow(
  deps: Pick<PhaseDeps, "version">,
  plan: DeployPlan,
  { github, login }: OwnSwarmPreviewsPlace,
): RenderedFile {
  return renderSwarmPreviewWorkflow(
    plan,
    {
      opscrewVersion: deps.version,
      github: { owner: github.owner, repo: github.repo },
      deploySshPublicKey: "",
      sshPort: login.port,
    },
    { sshUser: login.user },
  );
}

/** The recipe of `plan` for the Swarm of `pin`, and every file of it and the workflow in the repository. */
export function renderOwnSwarmPreviews(
  deps: Pick<PhaseDeps, "version">,
  plan: DeployPlan,
  input: OwnSwarmPreviewsPlace & {
    pin: Pick<OwnSwarmPin, "clusterId" | "dataNodeId">;
    env: Pick<PreviewEnvironment, "templates">;
  },
): { recipe: RenderedSwarmPreviewRecipe; files: RenderedFile[] } {
  const { github, login, pin, env } = input;
  const repository = `${github.owner}/${github.repo}`;
  const recipe = renderSwarmPreviewRecipe(plan, {
    repository,
    imageName: ghcrImageFor(repository, plan.app.key),
    clusterId: pin.clusterId,
    dataNodeId: pin.dataNodeId,
    env: env.templates,
    sshUser: login.user,
  });
  return { recipe, files: [ownSwarmPreviewWorkflow(deps, plan, input), ...recipe.repoFiles] };
}

/**
 * Whether OpsCrew sets the previews' wildcard record itself: the plan is on Cloudflare, and there is
 * a token. Without one the user sets the record.
 */
export function setsPreviewRecord(
  deps: Pick<PhaseDeps, "env">,
  plan: DeployPlan,
  services: Pick<ProvisionServices, "cloudflare">,
): boolean {
  return (
    plan.dns.provider === "cloudflare" &&
    (services.cloudflare !== undefined || Boolean(deps.env.CLOUDFLARE_API_TOKEN?.trim()))
  );
}

/** The infrastructure code of the wildcard record in the zone of `cloudflare`. */
export function ownSwarmPreviewInfra(
  deps: Pick<PhaseDeps, "version">,
  plan: DeployPlan,
  cloudflare: Pick<CloudflareSetup, "zoneId" | "accountId">,
): RenderedFile[] {
  return renderInfra(plan, {
    opscrewVersion: deps.version,
    github: { owner: "", repo: "" },
    deploySshPublicKey: "",
    cloudflare: { zoneId: cloudflare.zoneId, accountId: cloudflare.accountId },
  });
}

/**
 * How what the manager has (`facts`) differs from `recipe`, each in plain English; none when it is
 * all in place. `valuesSha256` is the digest of the previews' values, or `undefined` when this
 * computer can't tell, which leaves them out.
 */
export function ownSwarmPreviewDifferences(
  facts: SwarmPreviewsHostFacts,
  recipe: RenderedSwarmPreviewRecipe,
  valuesSha256: string | undefined,
): string[] {
  const out: string[] = [];
  const compare = (what: string, there: boolean, found: string | undefined, content: string) => {
    if (!there) out.push(`${what} is missing on the Swarm's manager.`);
    else if (found !== sha256Hex(content)) out.push(`${what} is another than the plan makes.`);
  };
  compare(
    `The preview command (${SWARM_PREVIEW_HELPER_PATH})`,
    facts.hasHelper,
    facts.helperSha256,
    recipe.helperScript,
  );
  compare("The previews' recipe", facts.hasManifest, facts.manifestSha256, recipe.manifest);
  compare(
    "The timer of the hourly cleanup",
    facts.hasGcTimer,
    facts.gcTimerSha256,
    recipe.gcTimerUnit,
  );
  compare(
    "The service of the hourly cleanup",
    facts.gcServiceSha256 !== undefined,
    facts.gcServiceSha256,
    recipe.gcServiceUnit,
  );
  const edge = `the stack ${recipe.edgeStack.stackName}, which serves the previews,`;
  if (!facts.hasEdgeStack) {
    out.push(`On the Swarm ${edge} isn't there, so no preview answers.`);
  } else {
    if (!facts.hasEdgeNetwork) out.push(`The network of ${edge} is missing.`);
    compare(
      `The file of ${edge}`,
      facts.edgeStackSha256 !== undefined,
      facts.edgeStackSha256,
      recipe.edgeStack.stackYaml,
    );
    compare(
      `The Caddyfile of ${edge}`,
      facts.edgeCaddyfileSha256 !== undefined,
      facts.edgeCaddyfileSha256,
      recipe.edgeStack.caddyfile,
    );
  }
  if (!facts.hasKeyLine) {
    out.push(
      "The preview key is not in the login user's authorized_keys, so pull requests' preview jobs can't reach the manager.",
    );
  }
  if (valuesSha256 !== undefined && facts.valuesSha256 !== valuesSha256) {
    out.push(
      facts.valuesSha256 === undefined
        ? "The previews' values file (values.env) is missing or can't be read."
        : "The previews' values (values.env) are others than this computer has.",
    );
  }
  return out;
}
