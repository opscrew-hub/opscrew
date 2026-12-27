// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are GitHub/Forgejo/Gitea Actions syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import { gitPlatformByCicdProvider } from "@opscrew/git-platforms";
import { CICD_HOSTS, type DeployPlan, isCloudTarget } from "@opscrew/plan-schema";
import type { RuntimeContext } from "../runtime";
import type { RenderedFile } from "../types";
import { PIPELINE_FACTS } from "./git-host-facts";
import { deploySecretName } from "./shared";
import { templateOf } from "./template";

/**
 * Optional Actions secret carrying a `write:package` / `read:package` token for private Forgejo or
 * Gitea container registries when the automatic `GITHUB_TOKEN` cannot access packages.
 */
export const FORGE_REGISTRY_TOKEN_SECRET = "OPSCREW_REGISTRY_TOKEN";

/** Whether the plan's workflow runs on Forgejo or Gitea: on an instance it names itself. */
export function onForge(plan: Pick<DeployPlan, "cicd">): boolean {
  return PIPELINE_FACTS[plan.cicd.provider].namesInstance;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The host name in an address the user gave, in lower case, or `fallback` without one. */
export function normalizeHost(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const cleaned = raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .toLowerCase();
  return cleaned.length > 0 ? cleaned : fallback;
}

/**
 * The Forgejo or Gitea instance the plan's repository is on (`cicd.host`, or Codeberg or
 * gitea.com), and its container registry. Both go into the workflow's scripts, so each must be a
 * plain host name, with or without a port.
 */
export function forgeHosts(plan: Pick<DeployPlan, "cicd">): { host: string; registryHost: string } {
  const fallback = gitPlatformByCicdProvider(plan.cicd.provider).defaultHost;
  const named = (field: "host" | "registryHost", raw: string | undefined): string => {
    const host = normalizeHost(raw, fallback);
    if (/^[a-z0-9._-]+(:[0-9]+)?$/.test(host)) return host;
    throw new OpsCrewError("INVALID_INPUT", `cicd.${field} in the plan is not a host name.`, {
      hint: `Set cicd.${field} to the instance's address without https:// or a path, for example git.example.com, then run the command again.`,
    });
  };
  const host = named("host", plan.cicd.host);
  const { registryHost } = plan.cicd;
  return { host, registryHost: registryHost ? named("registryHost", registryHost) : host };
}

/**
 * Adapts OpsCrew's VPS GitHub Actions deploy workflow for Forgejo Actions (`forgejo-actions`) or
 * Gitea Actions (`gitea-actions`) with ONLY the documented differences from
 * `specs/043-forgejo-gitea/research.md`:
 *
 * 1. Native workflow path (`.forgejo/workflows/...` or `.gitea/workflows/...`), preserved from
 *    `plan.cicd.workflowPath`.
 * 2. Instance OCI container registry (`cicd.registryHost ?? cicd.host ?? codeberg.org|gitea.com`)
 *    in place of `ghcr.io`, authenticating both build and deploy server logins with
 *    `${{ secrets.<prefixed OPSCREW_REGISTRY_TOKEN> || secrets.GITHUB_TOKEN }}`.
 * 3. No `environment:` job blocks (neither Forgejo nor Gitea supports deployment environments;
 *    `githubEnvironment(plan)` returns `undefined` and secrets live at repository scope with
 *    OpsCrew's per-environment prefixes).
 * 4. `runs-on:` targets `<runnerLabel>` directly for self-hosted `forgejo-runner` / `act_runner`
 *    daemons (rather than `[self-hosted, <runnerLabel>]`) and `ubuntu-latest` for docker-mode
 *    runners (never GitHub-only `ubuntu-24.04-arm`).
 * 5. No image retention job, which knows only GitHub's packages API: the hosts' own cleanup rules
 *    remove old images.
 * 6. The check of a rollback's or a promotion's image asks the instance's own API about the run
 *    that built it (`jobs.ts`), and nothing signs images.
 */
export function renderForgejoOrGiteaWorkflow(
  plan: DeployPlan,
  ctx: RuntimeContext,
  renderVpsTemplate: (plan: DeployPlan, ctx: RuntimeContext) => RenderedFile,
): RenderedFile {
  const displayName = CICD_HOSTS[plan.cicd.provider].platform;
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `${displayName} Actions workflows are supported only for cloud server and own-server targets (not "${plan.target.provider}").`,
      {
        hint: `Switch target.provider to a cloud VPS or own server, or use github-actions for "${plan.target.provider}".`,
      },
    );
  }
  const { registryHost } = forgeHosts(plan);
  const escapedRegistry = escapeRegex(registryHost);
  const registryTokenExpr = `\${{ secrets.${deploySecretName(plan, FORGE_REGISTRY_TOKEN_SECRET)} || secrets.GITHUB_TOKEN }}`;

  const rendered = renderVpsTemplate(plan, ctx);

  // Apply only the verified Forgejo / Gitea deltas.
  const content = rendered.content
    .replaceAll("GitHub Container Registry", `${displayName} Container Registry`)
    .replaceAll("ghcr\\.io/", `${escapedRegistry}/`)
    .replaceAll("ghcr.io", registryHost)
    .replaceAll("    password: ${{ secrets.GITHUB_TOKEN }}", `    password: ${registryTokenExpr}`)
    .replaceAll(
      "    REGISTRY_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
      `    REGISTRY_TOKEN: ${registryTokenExpr}`,
    )
    .replaceAll("runs-on: ubuntu-24.04-arm", "runs-on: ubuntu-latest")
    .replace(/runs-on: \[self-hosted, ([^\]]+)\]/g, "runs-on: $1");

  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    template: templateOf("forgejo-gitea-deploy"),
    content,
  };
}
