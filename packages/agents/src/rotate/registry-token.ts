/**
 * `opscrew rotate registry-token` (059, D24): the login of the user's registry, which the deploy
 * pipeline pushes the image with and the server pulls it with, replaced in the pipeline's secrets.
 * At a Git host's own registry it is a token alone, of the user the host's own token belongs to.
 * The new login is checked at the registry before it replaces the old one, which no one can read
 * back, and a deploy proves it. OpsCrew can't revoke the old token: it has no access to the
 * registry's accounts, and doesn't know which token that was.
 */
import { canonicalJson, isUserFacingError, OpsCrewError, sha256Hex } from "@opscrew/core";
import {
  deploySecretName,
  FORGE_REGISTRY_TOKEN_SECRET,
  REGISTRY_USER_SECRET,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import type { GitPlatformSetup } from "../provision/git-platform";
import { requestApproval } from "../shared/approvals";
import { codeOf, continued, hintOf } from "../shared/errors";
import { registryLoginOf } from "./on-platform";
import { platformHost, platformSecretsText } from "./platform-host";
import { checkRegistryLogin } from "./registry-login";

/**
 * Replaces the registry's login in the deploy pipeline's secrets with the one set in
 * `OPSCREW_REGISTRY_USER` and `OPSCREW_REGISTRY_TOKEN` (set: the caller checked), after one
 * approval bound to its hash, and proves it with a deploy.
 * @throws OpsCrewError saying whether the pipeline still has the old login.
 */
export async function replaceRegistryLogin(
  deps: PhaseDeps,
  plan: DeployPlan,
  input: { setup: GitPlatformSetup; again: string; sleep?: (ms: number) => Promise<void> },
): Promise<void> {
  const { setup, again } = input;
  const tokenAlone = registryLoginOf(plan) === "optional-token";
  const token = deps.env[FORGE_REGISTRY_TOKEN_SECRET]?.trim() ?? "";
  deps.redactor.addLiteral(token, FORGE_REGISTRY_TOKEN_SECRET);
  const host = await platformHost(deps, plan, setup, input.sleep);
  await host.requireProof(again);
  // The proof logs in as who starts it: the owner of the Git host's token.
  const user = tokenAlone
    ? await setup.client.whoAmI()
    : (deps.env[REGISTRY_USER_SECRET]?.trim() ?? "");
  const image = setup.containerImage;
  const userSecret = deploySecretName(plan, REGISTRY_USER_SECRET);
  const tokenSecret = deploySecretName(plan, FORGE_REGISTRY_TOKEN_SECRET);
  const names = tokenAlone ? [tokenSecret] : [userSecret, tokenSecret];
  const secrets = platformSecretsText(host, names);
  const variables = tokenAlone
    ? FORGE_REGISTRY_TOKEN_SECRET
    : `${REGISTRY_USER_SECRET} and ${FORGE_REGISTRY_TOKEN_SECRET}`;
  await host.requireNoDeploy(again, "Nothing was changed.");
  const hash = sha256Hex(
    canonicalJson({
      credential: "registry-token",
      environment: deps.paths.environment,
      app: plan.app.name,
      repository: host.repository,
      place: host.environment ?? null,
      secrets: names,
      image,
      branch: host.branch,
      workflow: host.workflowPath,
      notes: host.notes,
      fingerprint: sha256Hex(`${user}\n${token}`),
    }),
  );
  await requestApproval(deps, {
    title: `Replace the registry login of ${deps.paths.environment}`,
    details: [
      tokenAlone
        ? `The token in ${variables} replaces the one the deploys use for ${image} (one set before, or the run's own); it is never shown.`
        : `The login in ${variables} replaces the one the deploys use for ${image}; the token is never shown.`,
      `1. The registry is asked whether the new login may push and pull ${image}: an upload is started there and cancelled, and nothing is pushed. If it may not, OpsCrew stops here.`,
      `2. ${secrets} ${tokenAlone ? "is" : "are"} replaced.`,
      ...host.notes.map((note) => `   ${note}`),
      `3. A deploy of ${host.branch} is started and followed to its end: it pushes the image and the server pulls it, both with the new login.`,
      "The old token keeps working at the registry until you delete it there, which OpsCrew can't do for you.",
      `Rotation hash: ${hash}`,
    ].join("\n"),
    hash,
    refused: {
      plan: "replacement of the registry login",
      unchanged: `Nothing in ${host.name} was changed.`,
      again,
    },
  });
  try {
    deps.reporter.step(`Asking the registry whether the new login may push and pull ${image}`);
    await checkRegistryLogin(deps, { image, user, token });
    await host.requireNoDeploy(again, "");
  } catch (error) {
    throw continued(error, {
      said: `This run changed nothing in ${host.name}.`,
      next: `Then run \`${again}\` again.`,
      fallback: `Fix what it names (a token of the registry that may push and pull this image). Where this computer can't reach the registry, \`opscrew provision\` stores the login without asking it. `,
    });
  }
  await host.limit().catch((error: unknown) => {
    throw continued(error, {
      said: `This run didn't replace the login in ${host.name}.`,
      next: `Then run \`${again}\` again.`,
    });
  });
  deps.reporter.step(`Replacing ${secrets}`);
  if (!tokenAlone) {
    await host.store(userSecret, user).catch((error: unknown) => {
      throw continued(error, {
        said: `${host.name} may have the new user name with the old token, and then a deploy can't log in to the registry.`,
        next: `Run \`${again}\` again now.`,
      });
    });
  }
  // The two are stored one after the other, and with only the first a deploy can't log in.
  await host
    .store(tokenSecret, token)
    .catch(() => host.store(tokenSecret, token))
    .catch((error: unknown) => {
      if (!isUserFacingError(error)) throw error;
      throw new OpsCrewError(
        codeOf(error),
        `${error.message.replace(/\s+$/, "")} ${
          tokenAlone
            ? `${host.name} may still have the old token: don't delete it yet.`
            : `${host.name} has the new user name, but maybe still the old token: unless both are of one account, a deploy can't log in to the registry.`
        }`,
        { hint: `${hintOf(error)}Run \`${again}\` again now.`, cause: error },
      );
    });
  try {
    await host.prove({
      hash,
      again,
      proves: "the new registry login",
      waits: "the new registry login has not proved itself yet",
    });
  } catch (error) {
    throw continued(error, {
      said: `${host.name} has the new login, which the registry accepted. The old token still works there: don't delete it yet.`,
      next: `To go back to it, set ${variables} to the old ${tokenAlone ? "token" : "login"} and run \`opscrew provision\`.`,
    });
  }
}
