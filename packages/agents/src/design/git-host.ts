/**
 * The Git host a new plan's CI is written for (#594): the one the repository's `origin` is on. A
 * plan that exists keeps its own, and `--set cicd.provider=<origin's>` moves it to origin's.
 *
 * Nothing here reads a token. `cicd.host` only names the instance in the plan: which instance a
 * token is used for stays the user's own setting (`GITLAB_HOST` and the like, GHSA-f4v5).
 */
import type { GitPlatformDefinition, GitPlatformRemote } from "@opscrew/contracts";
import { listText, namesHost, OpsCrewError, orText } from "@opscrew/core";
import {
  detectGitPlatform,
  GIT_PLATFORMS,
  gitPlatformByCicdProvider,
  gitPlatformPlanning,
} from "@opscrew/git-platforms";
import {
  type DeployPlan,
  DeployPlanSchema,
  isCloudProvider,
  type Requirements,
  workflowPathFor,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followOriginStep } from "../shared/git-platform";
import { gitClient } from "../shared/github";

type Cicd = DeployPlan["cicd"];
/** The fields of `cicd` a Git host decides. */
export type GitHostFields = Pick<Cicd, "provider" | "registry" | "host" | "registryHost" | "pool">;
/** What `--set cicd.<field>=<value>` gave. */
export type CicdSettings = Partial<Record<(typeof CICD_SET_FIELDS)[number], string>>;

/** The `cicd` fields `opscrew design --set` takes. */
export const CICD_SET_FIELDS = ["registryHost", "pool", "provider"] as const;

/** Where the repository's `origin` is. */
export interface Origin {
  found?: { platform: GitPlatformDefinition; remote: GitPlatformRemote };
  /** The host of an address no platform recognises; absent for a folder on a disk. */
  unknownHost?: string;
  /** An address OpsCrew recognises and can't use (Azure DevOps over http://). */
  problem?: unknown;
}

/** The `--set cicd.*` settings among `flags`, and the other flags. */
export function cicdSetFlags(flags: readonly string[] | undefined): {
  settings: CicdSettings;
  rest: string[] | undefined;
} {
  if (flags === undefined) return { settings: {}, rest: undefined };
  const settings: CicdSettings = {};
  const rest: string[] = [];
  for (const flag of flags) {
    if (!/^cicd\./i.test(flag)) {
      rest.push(flag);
      continue;
    }
    const at = flag.indexOf("=");
    const name = (at < 0 ? flag : flag.slice(0, at)).slice("cicd.".length);
    const field = CICD_SET_FIELDS.find((each) => each === name);
    const value = at < 0 ? "" : flag.slice(at + 1).trim();
    if (field === undefined || value === "") {
      throw new OpsCrewError(
        "INVALID_INPUT",
        field === undefined
          ? `--set cicd.${name} is not a setting \`opscrew design\` takes. Nothing was written.`
          : `--set cicd.${name} has no value. Nothing was written.`,
        {
          hint: `Of the plan's cicd fields it takes ${listText(CICD_SET_FIELDS.map((each) => `cicd.${each}=<value>`))}. Change any other one in the plan file.`,
        },
      );
    }
    settings[field] = value;
  }
  return { settings, rest };
}

/** The host in a remote's address, without the name and password it may hold. */
function hostOfRemote(url: string): string | undefined {
  if (/^(?:https?|ssh|git):\/\//i.test(url)) {
    try {
      return new URL(url).host.toLowerCase() || undefined;
    } catch {
      return undefined;
    }
  }
  // `git@host:path`; one letter before the colon is a Windows drive.
  return /^(?:[^@/\\\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?![\\])/.exec(url)?.[1]?.toLowerCase();
}

/** Reads the repository's `origin`; empty without git, a repository or an origin. */
export async function readOrigin(
  deps: Pick<PhaseDeps, "paths" | "runner" | "env" | "redactor">,
): Promise<Origin> {
  const url = await gitClient(deps)
    .remoteUrl("origin")
    .catch(() => undefined);
  if (!url) return {};
  try {
    const found = detectGitPlatform(url, deps.env);
    if (found !== undefined) return { found };
  } catch (problem) {
    return { problem };
  }
  const unknownHost = hostOfRemote(url);
  return unknownHost === undefined ? {} : { unknownHost };
}

const onGitHub = (cicd: Pick<Cicd, "provider">) => cicd.provider === "github-actions";

/**
 * The git platform `plan` deploys from: `cicd.provider`, its `registry`, a self-managed platform's
 * `host` and `registryHost`, and Azure Pipelines' `pool`.
 */
export function gitPlatformOf(plan: Pick<DeployPlan, "cicd">): GitHostFields {
  const { provider, registry, host, registryHost, pool } = plan.cicd;
  return {
    provider,
    registry,
    ...(host === undefined ? {} : { host }),
    ...(registryHost === undefined ? {} : { registryHost }),
    ...(pool === undefined ? {} : { pool }),
  };
}

/** `cicd.registry` for a registry of the user's, from its address. */
function registryAt(registryHost: string): NonNullable<Cicd["registry"]> {
  if (registryHost.startsWith("ghcr.io/")) return "ghcr";
  return registryHost.startsWith("docker.io/") ? "docker-hub" : "acr";
}

/** `fields` with the registry and the pool the user set. */
function withSettings(fields: GitHostFields, set: CicdSettings): GitHostFields {
  const { registryHost, pool } = set;
  if (registryHost === undefined && pool === undefined) return fields;
  if (onGitHub(fields)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "cicd.registryHost and cicd.pool are for a repository that isn't on GitHub, and this plan is for GitHub Actions. Nothing was written.",
      { hint: "Run `opscrew design` again without them." },
    );
  }
  const { externalRegistry } = gitPlatformPlanning(gitPlatformByCicdProvider(fields.provider));
  return {
    ...fields,
    ...(registryHost === undefined
      ? {}
      : {
          registryHost,
          ...(externalRegistry === undefined ? {} : { registry: registryAt(registryHost) }),
        }),
    ...(pool === undefined ? {} : { pool }),
  };
}

/** The fields of a plan for the repository `origin` is. */
function fieldsAt({ platform, remote }: NonNullable<Origin["found"]>): GitHostFields {
  return {
    provider: platform.cicdProvider as Cicd["provider"],
    registry: platform.registryId as NonNullable<Cicd["registry"]>,
    ...(remote.host === platform.defaultHost ? {} : { host: remote.host }),
  };
}

/** The Git host of the plan design writes. */
export interface DesignedGitHost {
  /** Written over the plan's own `cicd`; absent: design writes them as it does for GitHub. */
  fields?: GitHostFields;
  /** The plan that exists, on origin's host where the user asked for that. */
  previous: DeployPlan | undefined;
  /** The provider the plan ends with. */
  provider: Cicd["provider"];
  /**
   * This computer only: the host the app's images are built on, which isn't GitHub, so a new plan
   * can't run one of them here and builds its own.
   */
  imagesOn?: string;
  /** What the user has to know or do, each said once. */
  warnings: string[];
}

/**
 * Decides the Git host of the plan design writes, before anything is priced or written:
 *
 * - a plan that exists keeps its own, with a warning and the one step when origin is elsewhere;
 * - a new plan takes origin's; with an origin nobody knows, prod's, else GitHub's as always;
 * - `set.provider` (origin's only) moves a plan that exists to origin's host.
 *
 * A mail server and this computer deploy nothing from CI, so their plans stay GitHub's as always.
 * @throws OpsCrewError when the target can't deploy from that host, when `set` doesn't fit it, and,
 * unless `preview`, when it needs a value only the user knows.
 */
export function designGitHost(input: {
  origin: Origin;
  env: PhaseDeps["env"];
  requirements: Pick<Requirements, "provider" | "signImages" | "deployTags">;
  previous: DeployPlan | undefined;
  /** Prod's plan, for another environment. */
  prod?: DeployPlan | undefined;
  mail: boolean;
  /** What a message calls the target. */
  targetName: string;
  set?: CicdSettings;
  /** Only prices the options: what is missing is a warning. */
  preview?: boolean;
  /** `opscrew design`'s own flags for this app and environment. */
  flags: string;
}): DesignedGitHost {
  const { origin, previous, prod, requirements, flags } = input;
  const set = input.set ?? {};
  const target = requirements.provider;
  if (input.mail || target === "localhost") {
    if (Object.keys(set).length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set cicd.${Object.keys(set)[0]} does nothing for ${input.mail ? "a mail server" : "an app on this computer"}: it isn't deployed from a pipeline. Nothing was written.`,
        { hint: "Run `opscrew design` again without it." },
      );
    }
    // A prod on this computer too says GitHub whatever origin is.
    const at = [origin.found?.platform.cicdProvider, prod?.cicd.provider].find(
      (provider) => provider !== undefined && provider !== "github-actions",
    );
    return {
      previous,
      provider: previous?.cicd.provider ?? "github-actions",
      ...(input.mail || previous !== undefined || at === undefined
        ? {}
        : { imagesOn: gitPlatformByCicdProvider(at).displayName }),
      warnings: [],
    };
  }
  if (previous === undefined && origin.problem !== undefined) throw origin.problem;
  const { found } = origin;
  const warnings: string[] = [];
  const moving = set.provider !== undefined;
  if (set.provider !== undefined) requireOriginsProvider(origin, set.provider, flags);

  let fields: GitHostFields;
  if (previous !== undefined && !moving) fields = gitPlatformOf(previous);
  else {
    const at = found === undefined ? undefined : fieldsAt(found);
    // A plan on the same platform already has what only the user knows (its registry, its pool).
    const known = [previous, prod].find((plan) => plan?.cicd.provider === at?.provider);
    if (at !== undefined && known !== undefined) {
      const { host: before, ...rest } = gitPlatformOf(known);
      // An SSH address doesn't give the https port the plan may already name.
      const host = before?.replace(/:\d+$/, "") === at.host ? before : at.host;
      fields = { ...rest, ...(host === undefined ? {} : { host }) };
    } else if (at !== undefined) fields = at;
    else if (prod !== undefined) fields = gitPlatformOf(prod);
    else fields = { provider: "github-actions", registry: "ghcr" };
  }
  fields = withSettings(fields, set);
  requireTarget(target, input.targetName, fields.provider);

  const github = onGitHub(fields);
  if (!github && (previous === undefined || moving || Object.keys(set).length > 0)) {
    const missing = missingValues(fields, found, flags);
    if (missing !== undefined && input.preview !== true) throw missing;
    if (missing !== undefined) warnings.push(`${missing.message} ${missing.hint}`);
  }
  if (previous === undefined && !github) {
    const { displayName } = gitPlatformByCicdProvider(fields.provider);
    const left = [
      ...(requirements.signImages === true ? ["signing images"] : []),
      ...(requirements.deployTags !== undefined && requirements.deployTags !== "off"
        ? ["tagging deploys"]
        : []),
    ];
    if (left.length > 0) {
      warnings.push(
        `Left out of the plan: ${listText(left)}. OpsCrew does that only for a repository on GitHub so far, and this one is on ${displayName}.`,
      );
    }
    const note = gitPlatformPlanning(gitPlatformByCicdProvider(fields.provider)).registryNote;
    if (note !== undefined && fields.registryHost === undefined) {
      warnings.push(
        `${note} To push to another registry, run \`opscrew design${flags} --set cicd.registryHost=ghcr.io/<owner>\` (or docker.io/<namespace>).`,
      );
    }
  }
  if (found !== undefined) {
    if (found.platform.cicdProvider === fields.provider) {
      warnings.push(...unnamedInstance(found, input.env));
    } else {
      warnings.push(
        `The plan deploys from ${gitPlatformByCicdProvider(fields.provider).displayName}, but the repository's origin is on ${found.platform.displayName} (${found.remote.host}), so \`opscrew provision\` will stop. A plan that exists keeps its Git host. ${followOriginStep(found.platform, flags)}`,
      );
    }
  } else if (origin.unknownHost !== undefined && github) {
    warnings.push(unknownHostText(origin.unknownHost, flags));
  }

  const moved =
    previous === undefined || (!moving && Object.keys(set).length === 0)
      ? undefined
      : validOnHost(planOnGitHost(previous, fields), flags);
  return {
    // GitHub's plan without another one to follow is written as it always was.
    ...(previous === undefined && !(github && (prod === undefined || onGitHub(prod.cicd)))
      ? { fields }
      : {}),
    previous: moved?.plan ?? previous,
    provider: fields.provider,
    warnings: moved?.line === undefined ? warnings : [...warnings, moved.line],
  };
}

/** Stops unless `provider` is the one of the host origin is on: `--set` follows origin, no more. */
function requireOriginsProvider(origin: Origin, provider: string, flags: string): void {
  const { found } = origin;
  if (found?.platform.cicdProvider === provider) return;
  throw new OpsCrewError(
    "INVALID_INPUT",
    found === undefined
      ? `--set cicd.provider=${provider} takes the Git host the repository's origin is on, and ${origin.unknownHost === undefined ? "there is no origin on a Git host" : `OpsCrew doesn't know which one ${origin.unknownHost} is`}. Nothing was written.`
      : `--set cicd.provider=${provider} doesn't fit this repository: its origin is on ${found.platform.displayName} (${found.remote.host}). Nothing was written.`,
    {
      hint:
        found !== undefined
          ? `Run \`opscrew design${flags} --set cicd.provider=${found.platform.cicdProvider}\`, or change origin first.`
          : origin.unknownHost === undefined
            ? "Add the remote with `git remote add origin <address>`, then run the command again."
            : `Set ${orText(hostVariables())} to ${origin.unknownHost} in your environment, whichever it is, then run the command again.`,
    },
  );
}

/** The variables that name an instance of a platform people host themselves on any address. */
function hostVariables(): string[] {
  return GIT_PLATFORMS.flatMap((platform) => {
    const { hostVariable, externalRegistry } = gitPlatformPlanning(platform);
    // Azure DevOps is recognised by its paths, on any host.
    return hostVariable === undefined || externalRegistry !== undefined ? [] : [hostVariable];
  });
}

function unknownHostText(host: string, flags: string): string {
  const providers = GIT_PLATFORMS.filter((platform) =>
    hostVariables().includes(gitPlatformPlanning(platform).hostVariable ?? ""),
  );
  return `The repository's origin is on ${host}, which OpsCrew doesn't recognise, so the plan is written for GitHub. If it is your own ${orText(providers.map((each) => each.displayName))}, set ${orText(hostVariables())} to ${host} in your environment, then run \`opscrew design${flags} --set cicd.provider=<provider>\` with ${orText(providers.map((each) => each.cicdProvider))}.`;
}

/** What to set when origin's instance isn't the public one and nothing here names it. */
function unnamedInstance(
  { platform, remote }: NonNullable<Origin["found"]>,
  env: PhaseDeps["env"],
): string[] {
  const { hostVariable } = gitPlatformPlanning(platform);
  if (
    hostVariable === undefined ||
    remote.host === platform.defaultHost ||
    namesHost(env[hostVariable], remote.host)
  ) {
    return [];
  }
  return [
    `The repository's origin is on ${remote.host}, and nothing on this computer says that it is your ${platform.displayName}, so OpsCrew won't use your token there. If it is, set ${hostVariable}=${remote.host} in your environment before you run \`opscrew provision\`. cicd.host in the plan doesn't replace it: anyone who can change the repository can change that.`,
  ];
}

/** Stops when `target` can't be deployed from `provider`'s pipelines (the plan schema's rule). */
function requireTarget(
  target: Requirements["provider"],
  name: string,
  provider: Cicd["provider"],
): void {
  if (provider === "github-actions" || target === "own" || isCloudProvider(target)) return;
  const { displayName } = gitPlatformByCicdProvider(provider);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't deploy to ${name} from a repository on ${displayName} yet: off GitHub, its pipelines deploy only to a cloud server or a server you already have. Nothing was written.`,
    {
      hint: "Run `opscrew interview` and choose a cloud server or a server you already have, then run `opscrew design` again. Or keep the repository on GitHub.",
    },
  );
}

/** The refusal naming every field of `fields` only the user can fill in. */
function missingValues(
  fields: GitHostFields,
  found: Origin["found"],
  flags: string,
): OpsCrewError | undefined {
  const platform = gitPlatformByCicdProvider(fields.provider);
  const { externalRegistry, ownPool } = gitPlatformPlanning(platform);
  const registry = externalRegistry === "required" && fields.registryHost === undefined;
  const pool =
    ownPool === true &&
    fields.pool === undefined &&
    found !== undefined &&
    found.remote.host !== platform.defaultHost;
  if (!registry && !pool) return undefined;
  const { displayName } = platform;
  const why = [
    ...(registry
      ? [
          `${displayName} has no container registry of its own, so the plan has to say where the pipeline pushes the app's image (cicd.registryHost).`,
        ]
      : []),
    ...(pool
      ? [
          `${found.remote.host} has no machines of its own to run pipelines, so the plan has to name an agent pool you already run (cicd.pool).`,
        ]
      : []),
  ];
  const set = [
    ...(registry ? [" --set cicd.registryHost=<name>.azurecr.io"] : []),
    ...(pool ? [" --set cicd.pool=<pool>"] : []),
  ].join("");
  return new OpsCrewError("PHASE_PRECONDITION", `${why.join(" ")} Nothing was written.`, {
    hint: `Run \`opscrew design${flags}${set}\`${registry ? " (or ghcr.io/<owner>, or docker.io/<namespace>)" : ""}. OpsCrew's guide on ${displayName} explains ${registry ? 'the choices under "The registry"' : "the pool"}.`,
  });
}

/** The refusal of a plan on this computer that could only run an image built on `host`. */
export function noImageHere(host: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `This app can't run on this computer yet: OpsCrew runs an image another environment built only from GitHub's registry, and this repository is on ${host}. Nothing was written.`,
    {
      hint: "It runs here when this computer can build the image itself: from OpsCrew's Dockerfile, without the local runner and not promoted from another environment. Or run `opscrew interview` and choose a server.",
    },
  );
}

/** `plan` for the Git host `fields` say, with that host's workflow path and what it can't have off. */
export function planOnGitHost(plan: DeployPlan, fields: GitHostFields): DeployPlan {
  const { workflowPath, branch, deployTags, imageRetention, skipPaths } = plan.cicd;
  const same = plan.cicd.provider === fields.provider;
  const github = onGitHub(fields);
  return {
    ...plan,
    ...(github ? {} : { supplyChain: { ...plan.supplyChain, sign: false } }),
    cicd: {
      ...fields,
      workflowPath: same
        ? workflowPath
        : workflowPathFor(plan.app.key, plan.environment?.name, fields.provider),
      branch,
      deployTags: github ? deployTags : { enabled: false, release: false },
      imageRetention,
      ...(skipPaths === undefined ? {} : { skipPaths }),
    },
  };
}

/**
 * `plan` when its Git host can have all of it, with the deploys moved to a runner on the server
 * where only that makes a Cloudflare Tunnel work there (GitLab), which `line` says.
 * @throws OpsCrewError `INVALID_INPUT` with the plan schema's own reason, before anything is written.
 */
export function validOnHost(plan: DeployPlan, flags: string): { plan: DeployPlan; line?: string } {
  if (onGitHub(plan.cicd)) return { plan };
  const parsed = DeployPlanSchema.safeParse(plan);
  if (parsed.success) return { plan };
  // What is wrong with the plan on any host is said by the check that comes after.
  const { registryHost: _registryHost, pool: _pool, host: _host, ...cicd } = plan.cicd;
  const onGitHubToo = DeployPlanSchema.safeParse({
    ...plan,
    cicd: { ...cicd, provider: "github-actions", registry: "ghcr" },
  });
  if (!onGitHubToo.success) return { plan };
  const { displayName } = gitPlatformByCicdProvider(plan.cicd.provider);
  const [issue] = parsed.error.issues;
  const field = issue?.path.join(".") ?? "";
  if (field === "target.access") {
    const onServer = DeployPlanSchema.safeParse({
      ...plan,
      environment: { ...plan.environment, runner: "server" },
    });
    if (onServer.success) {
      return {
        plan: onServer.data,
        line: `The deploys run on your server (environment.runner: server): ${displayName}'s own machines can't reach it over SSH behind the Cloudflare Tunnel.`,
      };
    }
  }
  throw new OpsCrewError(
    "INVALID_INPUT",
    `OpsCrew can't plan this on ${displayName}: ${field || "the plan"} ${issue?.message ?? "is not valid"}. Nothing was written.`,
    {
      hint:
        field === "target.access"
          ? `Run \`opscrew interview${flags}\` and choose DNS only or Cloudflare's proxy for how your server serves the site, then run \`opscrew design${flags}\` again.`
          : `Change that answer with \`opscrew interview${flags}\`, or the field in the plan file, then run \`opscrew design${flags}\` again. OpsCrew's guide on ${displayName} says what works there.`,
    },
  );
}
