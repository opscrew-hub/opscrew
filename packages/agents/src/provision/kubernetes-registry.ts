/**
 * The registry login the app's pods pull its image with (feature 111, T11116): the Secret
 * `<app>-registry` in the app's namespace, never a file, a log or a manifest in Git. It may only
 * read images. Kubernetes keeps it, so a later run needs the token again only to replace it.
 */
import {
  isOwnResource,
  type K8sClient,
  type K8sPlanSecretInput,
} from "@opscrew/connector-kubernetes";
import { OpsCrewError } from "@opscrew/core";
import {
  type ClusterPullFacts,
  k8sRegistrySecretName,
  kubernetesTarget,
  PIPELINES,
  PULL_TOKEN_VAR,
  PULL_USER_VAR,
} from "@opscrew/iac-templates";
import type { DeployPlan } from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { REGISTRY_TOKEN_VAR } from "./portainer";
import type { ProvisionOptions } from "./types";

/** The key of a `kubernetes.io/dockerconfigjson` Secret. */
const DOCKER_CONFIG = ".dockerconfigjson";

/** What the registry Secret holds for a public image: no login. */
const NO_LOGIN = JSON.stringify({ auths: {} });

/** The Secret `<app>-registry` as a plan takes it, and what the plan says of it. */
export interface PullSecret {
  readonly secret: K8sPlanSecretInput;
  readonly note: string;
}

const dockerConfig = (host: string, username: string, password: string): string =>
  JSON.stringify({
    auths: {
      [host]: {
        username,
        password,
        auth: Buffer.from(`${username}:${password}`).toString("base64"),
      },
    },
  });

/** The registry the deploy workflow pushes the app's image to. */
const registryHost = (plan: DeployPlan): string =>
  PIPELINES[plan.cicd.provider].image(plan).split("/")[0] ?? "";

/**
 * What OpsCrew's own registry Secret in the namespace holds, while it fits `host`. One of someone
 * else's is never read: the plan refuses its name.
 */
async function keptLogin(
  client: K8sClient,
  plan: DeployPlan,
  environment: string,
  host: string,
): Promise<string | undefined> {
  const live = await client.getResource(kubernetesTarget(plan).namespace, {
    apiVersion: "v1",
    kind: "Secret",
    name: k8sRegistrySecretName(plan),
  });
  if (live === undefined || !isOwnResource(live, { app: plan.app.name, environment })) {
    return undefined;
  }
  const encoded = (live.data as Record<string, unknown> | undefined)?.[DOCKER_CONFIG];
  if (typeof encoded !== "string") return undefined;
  const text = Buffer.from(encoded, "base64").toString("utf8");
  try {
    const auths = (JSON.parse(text) as { auths?: Record<string, unknown> }).auths;
    if (auths === undefined) return undefined;
    return Object.keys(auths).length === 0 || auths[host] !== undefined ? text : undefined;
  } catch {
    return undefined;
  }
}

/**
 * GitHub's answer on a token: whose it is and its scopes. Only a classic token has scopes, and
 * GitHub's container registry takes no other for pulls.
 */
async function githubTokenFacts(
  deps: Pick<PhaseDeps, "fetch" | "version">,
  token: string,
  hint: string,
): Promise<{ login: string; scopes: string[] | undefined }> {
  const response = await deps.fetch("https://api.github.com/user", {
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "user-agent": `opscrew/${deps.version}`,
    },
  });
  if (!response.ok) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `GitHub refused ${REGISTRY_TOKEN_VAR} (HTTP ${response.status}), so the cluster couldn't pull the app's image with it. Nothing was changed.`,
      { hint },
    );
  }
  const { login } = (await response.json()) as { login?: unknown };
  const scopes = response.headers.get("x-oauth-scopes");
  return {
    login: typeof login === "string" ? login : "opscrew",
    scopes:
      scopes === null
        ? undefined
        : scopes
            .split(",")
            .map((scope) => scope.trim())
            .filter((scope) => scope !== ""),
  };
}

/** Reads one kind of login from the environment; undefined when it isn't set. */
type ReadLogin = (
  deps: Pick<PhaseDeps, "env" | "fetch" | "redactor" | "version">,
  host: string,
  hint: string,
) => Promise<{ config: string; note: string } | undefined>;

const classicToken: ReadLogin = async (deps, host, hint) => {
  const token = deps.env[REGISTRY_TOKEN_VAR]?.trim();
  if (!token) return undefined;
  deps.redactor.addLiteral(token, REGISTRY_TOKEN_VAR);
  const { login, scopes } = await githubTokenFacts(deps, token, hint);
  const more = scopes?.filter((scope) => scope !== "read:packages") ?? [];
  if (scopes === undefined || !scopes.includes("read:packages") || more.length > 0) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${REGISTRY_TOKEN_VAR} ${
        scopes === undefined
          ? "is not a classic token, and GitHub's container registry takes only those for a pull"
          : more.length > 0
            ? `may do more than read packages (${more.join(", ")}), and everyone who can read Secrets in the namespace could use it`
            : "may not read packages"
      }. Nothing was changed.`,
      { hint },
    );
  }
  return {
    config: dockerConfig(host, login, token),
    note: `Your pods pull the app's image with ${REGISTRY_TOKEN_VAR}, kept only in the namespace. It can only read packages, but GitHub can't limit such a token to one image: it reads every package ${login} can. To narrow that, use a token of a GitHub account that has access to this repository's package alone.`,
  };
};

const deployToken: ReadLogin = async (deps, host, hint) => {
  const user = deps.env[PULL_USER_VAR]?.trim();
  const token = deps.env[PULL_TOKEN_VAR]?.trim();
  if (!token && !user) return undefined;
  if (token) deps.redactor.addLiteral(token, PULL_TOKEN_VAR);
  if (!token || !user) {
    throw new OpsCrewError(
      "CREDENTIALS_MISSING",
      `${token ? PULL_USER_VAR : PULL_TOKEN_VAR} is not set, so OpsCrew has only half of the login your cluster pulls the app's image with. Nothing was changed.`,
      { hint },
    );
  }
  if (token.startsWith("glpat-")) {
    throw new OpsCrewError(
      "CREDENTIALS_INVALID",
      `${PULL_TOKEN_VAR} is an access token, which can do more than read this project's images. Nothing was changed.`,
      { hint },
    );
  }
  return {
    config: dockerConfig(host, user, token),
    note: `Your pods pull the app's image with the project's deploy token (${PULL_USER_VAR}), kept only in the namespace. With only read_registry it can read this project's images and nothing else.`,
  };
};

const LOGINS: Readonly<Record<ClusterPullFacts["login"], ReadLogin>> = {
  "classic-token": classicToken,
  "deploy-token": deployToken,
};

/**
 * The registry Secret of `plan`'s app: the login set in the environment, else the one the
 * namespace has, else none with `publicImage`. It is always there, so the committed manifests can
 * name it.
 * @throws OpsCrewError `CREDENTIALS_MISSING` for a private image without a login, before any change.
 */
export async function pullSecret(
  deps: Pick<PhaseDeps, "env" | "fetch" | "paths" | "redactor" | "version">,
  plan: DeployPlan,
  input: { client: K8sClient; options: Pick<ProvisionOptions, "publicImage"> },
): Promise<PullSecret> {
  const { publicImage } = input.options;
  const host = registryHost(plan);
  const made = (config: string, note: string): PullSecret => {
    const entry = (JSON.parse(config) as { auths: Record<string, { auth?: string }> }).auths[host];
    if (entry?.auth !== undefined) deps.redactor.addLiteral(entry.auth, "registry login");
    return {
      secret: {
        name: k8sRegistrySecretName(plan),
        type: "kubernetes.io/dockerconfigjson",
        values: { [DOCKER_CONFIG]: config },
      },
      note,
    };
  };
  if (publicImage === true) {
    return made(NO_LOGIN, `Your pods pull the app's public image from ${host} without a login.`);
  }
  const { clusterPull } = PIPELINES[plan.cicd.provider];
  const given =
    clusterPull === undefined
      ? undefined
      : await LOGINS[clusterPull.login](deps, host, clusterPull.hint);
  if (given !== undefined) return made(given.config, given.note);
  const kept = await keptLogin(input.client, plan, deps.paths.environment, host);
  if (kept !== undefined && !(publicImage === false && kept === NO_LOGIN)) {
    return made(kept, "Your pods pull the app's image with the login the namespace has already.");
  }
  throw new OpsCrewError(
    "CREDENTIALS_MISSING",
    `Your cluster needs a login that may only read the app's image on ${host}, and none is set. Nothing was changed.`,
    clusterPull === undefined ? {} : { hint: clusterPull.hint },
  );
}
