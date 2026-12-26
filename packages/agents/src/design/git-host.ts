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
  OwnTargetSchema,
  ownMachineField,
  type Requirements,
  workflowPathFor,
} from "@opscrew/plan-schema";
import type { PhaseDeps } from "../context";
import { followOriginStep } from "../shared/git-platform";
import { gitClient } from "../shared/github";

type Cicd = DeployPlan["cicd"];
/** The fields of `cicd` a Git host decides. */
export type GitHostFields = Pick<
  Cicd,
  "provider" | "registry" | "host" | "registryHost" | "pool" | "runnerLabels"
>;
/** What `--set cicd.<field>=<value>` gave. */
export type CicdSettings = Partial<Record<(typeof CICD_SET_FIELDS)[number], string>>;

/** The `cicd` fields `--set` takes in `opscrew design` and `opscrew env add`. */
export const CICD_SET_FIELDS = ["registryHost", "pool", "runnerLabels", "provider"] as const;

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
          ? `--set cicd.${name} is not a setting OpsCrew takes. Nothing was written.`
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
  // `git@host:path`; one letter before the colon is a Windows drive, and `file://` a folder.
  return /^(?:[^@/\\\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):(?!\\|\/\/)/.exec(url)?.[1]?.toLowerCase();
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
 * `host` and `registryHost`, Azure Pipelines' `pool` and Bitbucket's `runnerLabels`.
 */
export function gitPlatformOf(plan: Pick<DeployPlan, "cicd">): GitHostFields {
  const { provider, registry, host, registryHost, pool, runnerLabels } = plan.cicd;
  return {
    provider,
    registry,
    ...(host === undefined ? {} : { host }),
    ...(registryHost === undefined ? {} : { registryHost }),
    ...(pool === undefined ? {} : { pool }),
    ...(runnerLabels === undefined ? {} : { runnerLabels }),
  };
}

/** `cicd.registry` for a registry of the user's, from its address. */
function registryAt(registryHost: string): NonNullable<Cicd["registry"]> {
  const [host] = registryHost.toLowerCase().split("/");
  if (host === "ghcr.io") return "ghcr";
  return host === "docker.io" ? "docker-hub" : "acr";
}

/** Registries of others: a job signs in to its own host's with a token they don't know. */
const OTHERS_REGISTRY =
  /^(?:ghcr\.io|quay\.io|public\.ecr\.aws|(?:.+\.)?(?:docker\.io|gcr\.io|azurecr\.io|amazonaws\.com|pkg\.dev))(?::|$)/;

/** `registryHost` as the address of the platform's own registry (`host[:port]`), else a refusal. */
function ownRegistryHost(registryHost: string, displayName: string, command: string): string {
  const host = registryHost.toLowerCase();
  if (/^[a-z0-9][a-z0-9._-]*(?::\d{1,5})?$/.test(host) && !OTHERS_REGISTRY.test(host)) return host;
  throw new OpsCrewError(
    "INVALID_INPUT",
    `cicd.registryHost ${registryHost} can't be used with ${displayName}: the pipeline pushes the image only to ${displayName}'s own registry, which it signs in to with ${displayName}'s token. Nothing was written.`,
    {
      hint: `Leave it out, or give the address of your ${displayName}'s registry without https:// or a path: \`${command} --set cicd.registryHost=registry.example.com\`.`,
    },
  );
}

/** `fields` with the registry, the pool and the runner labels (`a,b`) the user set. */
function withSettings(fields: GitHostFields, set: CicdSettings, command: string): GitHostFields {
  const { registryHost, pool, runnerLabels } = set;
  if (registryHost === undefined && pool === undefined && runnerLabels === undefined) return fields;
  if (onGitHub(fields)) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      "cicd.registryHost, cicd.pool and cicd.runnerLabels are for a repository that isn't on GitHub, and this plan is for GitHub Actions. Nothing was written.",
      { hint: `Run \`${command}\` again without them.` },
    );
  }
  const platform = gitPlatformByCicdProvider(fields.provider);
  const own = gitPlatformPlanning(platform).externalRegistry === undefined;
  return {
    ...fields,
    ...(registryHost === undefined
      ? {}
      : own
        ? { registryHost: ownRegistryHost(registryHost, platform.displayName, command) }
        : { registryHost, registry: registryAt(registryHost) }),
    ...(pool === undefined ? {} : { pool }),
    ...(runnerLabels === undefined
      ? {}
      : { runnerLabels: runnerLabels.split(",").map((label) => label.trim()) }),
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
  /** The plan that exists, on the Git host this design gives it. */
  previous: DeployPlan | undefined;
  /** The plan gets its host as a new one does: the finished plan is checked against it. */
  fresh: boolean;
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
 * A mail server and this computer deploy nothing from CI, so their plans are GitHub's as always,
 * and one that leaves this computer takes its host as a new plan does.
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
  /** The command that adds the environment, which the messages then name instead of design's. */
  adding?: string;
}): DesignedGitHost {
  const { origin, previous, prod, requirements, flags } = input;
  const command = input.adding ?? `opscrew design${flags}`;
  const set = input.set ?? {};
  const target = requirements.provider;
  if (input.mail || target === "localhost") {
    if (Object.keys(set).length > 0) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `--set cicd.${Object.keys(set)[0]} does nothing for ${input.mail ? "a mail server" : "an app on this computer"}: it isn't deployed from a pipeline. Nothing was written.`,
        { hint: `Run \`${command}\` again without it.` },
      );
    }
    // A prod on this computer too says GitHub whatever origin is.
    const at = [origin.found?.platform.cicdProvider, prod?.cicd.provider].find(
      (provider) => provider !== undefined && provider !== "github-actions",
    );
    return {
      previous:
        previous === undefined || onGitHub(previous.cicd)
          ? previous
          : planOnGitHost(previous, ON_GITHUB),
      fresh: false,
      provider: "github-actions",
      ...(input.mail || previous?.target.provider === "localhost" || at === undefined
        ? {}
        : { imagesOn: gitPlatformByCicdProvider(at).displayName }),
      warnings: [],
    };
  }
  // A plan on this computer has no Git host of its own to keep.
  const kept = previous?.target.provider === "localhost" ? undefined : previous;
  if (kept === undefined && origin.problem !== undefined) throw origin.problem;
  const { found } = origin;
  const warnings: string[] = [];
  const moving = set.provider !== undefined;
  if (set.provider !== undefined) requireOriginsProvider(origin, set.provider, command);

  let fields: GitHostFields;
  if (kept !== undefined && !moving) fields = gitPlatformOf(kept);
  else {
    const at = found === undefined ? undefined : fieldsAt(found);
    // A plan on the same platform already has what only the user knows (its registry, its pool).
    const known = [kept, prod].find((plan) => plan?.cicd.provider === at?.provider);
    if (found !== undefined && at !== undefined && known !== undefined) {
      const { host: before, registryHost, pool, ...rest } = gitPlatformOf(known);
      const elsewhere = otherInstance(before, found);
      if (elsewhere) {
        // Another instance: the old one's registry and agents aren't its own.
        fields = at;
        const left = [
          ...(registryHost === undefined || set.registryHost !== undefined
            ? []
            : [`cicd.registryHost (${registryHost})`]),
          ...(pool === undefined || set.pool !== undefined ? [] : [`cicd.pool (${pool})`]),
        ];
        if (left.length > 0) {
          warnings.push(
            `Left out of the plan: ${listText(left)}, since it was for ${before} and the repository's origin is on ${found.remote.host} now. If you need it there too, run \`${command} --set cicd.<field>=<value>\`.`,
          );
        }
      } else {
        // An SSH address doesn't give the https port the plan may already name.
        const host = before?.replace(/:\d+$/, "") === at.host ? before : at.host;
        fields = {
          ...rest,
          ...(host === undefined ? {} : { host }),
          ...(registryHost === undefined ? {} : { registryHost }),
          ...(pool === undefined ? {} : { pool }),
        };
      }
    } else if (at !== undefined) fields = at;
    else if (prod !== undefined) fields = gitPlatformOf(prod);
    else fields = ON_GITHUB;
  }
  fields = withSettings(fields, set, command);
  requireTarget(target, input.targetName, fields.provider, input.adding);

  const github = onGitHub(fields);
  if (!github && (kept === undefined || moving || Object.keys(set).length > 0)) {
    const missing = missingValues(fields, found, command, input.adding !== undefined);
    if (missing !== undefined && input.preview !== true) throw missing;
    if (missing !== undefined) warnings.push(`${missing.message} ${missing.hint}`);
  }
  if (kept === undefined && !github) {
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
        `${note} To push to another registry, run \`${command} --set cicd.registryHost=ghcr.io/<owner>\` (or docker.io/<namespace>).`,
      );
    }
  }
  if (found !== undefined) {
    if (found.platform.cicdProvider === fields.provider) {
      if (otherInstance(fields.host, found)) {
        warnings.push(
          `The plan is for ${displayNameOf(fields)} on ${fields.host}, but the repository's origin is on ${found.remote.host}. A plan that exists keeps its instance. ${followOriginStep(found.platform, flags)}`,
        );
      }
      warnings.push(...unnamedInstance(found, input.env));
    } else {
      warnings.push(
        `The plan deploys from ${gitPlatformByCicdProvider(fields.provider).displayName}, but the repository's origin is on ${found.platform.displayName} (${found.remote.host}), so \`opscrew provision\` will stop. A plan that exists keeps its Git host. ${followOriginStep(found.platform, flags)}`,
      );
    }
  } else if (origin.unknownHost !== undefined && github) {
    warnings.push(unknownHostText(origin.unknownHost, flags));
  }

  // GitHub's plan without another one to follow is written as it always was.
  const asBefore = github && (prod === undefined || onGitHub(prod.cicd));
  if (kept === undefined) {
    return {
      ...(asBefore ? {} : { fields }),
      previous:
        previous === undefined || (github && onGitHub(previous.cicd))
          ? previous
          : planOnGitHost(previous, fields),
      fresh: true,
      provider: fields.provider,
      warnings,
    };
  }
  const moved =
    !moving && Object.keys(set).length === 0
      ? undefined
      : validOnHost(planOnGitHost(kept, fields), command);
  return {
    previous: moved?.plan ?? kept,
    fresh: false,
    provider: fields.provider,
    warnings: moved?.line === undefined ? warnings : [...warnings, moved.line],
  };
}

/** GitHub's own fields. */
const ON_GITHUB: GitHostFields = { provider: "github-actions", registry: "ghcr" };

const displayNameOf = (cicd: Pick<Cicd, "provider">) =>
  gitPlatformByCicdProvider(cicd.provider).displayName;

/**
 * Whether a plan for `host` is for another instance than origin's, with their ports left out (an
 * SSH address gives none). A plan that names no host may be for either.
 */
function otherInstance(
  host: string | undefined,
  { remote }: NonNullable<Origin["found"]>,
): boolean {
  const bare = (name: string) => name.toLowerCase().replace(/:\d+$/, "");
  return host !== undefined && bare(host) !== bare(remote.host);
}

/** Stops unless `provider` is the one of the host origin is on: `--set` follows origin, no more. */
function requireOriginsProvider(origin: Origin, provider: string, command: string): void {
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
          ? `Run \`${command} --set cicd.provider=${found.platform.cicdProvider}\`, or change origin first.`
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
  adding: string | undefined,
): void {
  if (provider === "github-actions" || target === "own" || isCloudProvider(target)) return;
  const { displayName } = gitPlatformByCicdProvider(provider);
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `OpsCrew can't deploy to ${name} from a repository on ${displayName} yet: off GitHub, its pipelines deploy only to a cloud server or a server you already have. Nothing was written.`,
    {
      hint:
        adding === undefined
          ? "Run `opscrew interview` and choose a cloud server or a server you already have, then run `opscrew design` again. Or keep the repository on GitHub."
          : `Run \`${adding}\` again with --target and a cloud server provider or own (a server you already have). Or keep the repository on GitHub.`,
    },
  );
}

/** The refusal naming every field of `fields` only the user can fill in. */
function missingValues(
  fields: GitHostFields,
  found: Origin["found"],
  command: string,
  adding: boolean,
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
    hint: `Run \`${command}${set}\`${registry ? " (or ghcr.io/<owner>, or docker.io/<namespace>)" : ""}${adding ? ", with your other flags" : ""}. OpsCrew's guide on ${displayName} explains ${registry ? 'the choices under "The registry"' : "the pool"}.`,
  });
}

const NO_IMAGE_HINT =
  "It runs here when this computer can build the image itself: from OpsCrew's Dockerfile, without the local runner and not promoted from another environment. Or run `opscrew interview` and choose a server.";

/** Whether `error` is {@link noImageHere}. */
export const isNoImageHere = (error: unknown) =>
  error instanceof OpsCrewError && error.hint === NO_IMAGE_HINT;

/** The refusal of a plan on this computer that could only run an image built on `host`. */
export function noImageHere(host: string): OpsCrewError {
  return new OpsCrewError(
    "PHASE_PRECONDITION",
    `This app can't run on this computer yet: OpsCrew runs an image another environment built only from GitHub's registry, and this repository is on ${host}. Nothing was written.`,
    { hint: NO_IMAGE_HINT },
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

type Issue = { path: PropertyKey[]; message: string };

const fieldOf = (issue: Issue) => issue.path.join(".");

/** What the plan schema refuses in `plan` only because of its Git host. */
function hostIssues(plan: DeployPlan): Issue[] {
  if (onGitHub(plan.cicd)) return [];
  const issuesOf = (each: unknown): Issue[] => DeployPlanSchema.safeParse(each).error?.issues ?? [];
  const issues = issuesOf(plan);
  if (issues.length === 0) return [];
  // What is wrong with the plan on any host is said by the check that comes after.
  const {
    registryHost: _registryHost,
    pool: _pool,
    runnerLabels: _runnerLabels,
    host: _host,
    ...cicd
  } = plan.cicd;
  const key = (issue: Issue) => `${fieldOf(issue)} ${issue.message}`;
  const anywhere = new Set(issuesOf({ ...plan, cicd: { ...cicd, ...ON_GITHUB } }).map(key));
  return issues.filter((issue) => !anywhere.has(key(issue)));
}

/** `plan` with its deploys on a runner on the server, where a Cloudflare Tunnel is no obstacle. */
const deployedOnServer = (plan: DeployPlan): DeployPlan => ({
  ...plan,
  environment: { deploySource: { from: "main" }, ...plan.environment, runner: "server" },
});

/**
 * `plan` when its Git host can have all of it, with the deploys moved to a runner on the server
 * where only that makes a Cloudflare Tunnel work there (GitLab), which `line` says.
 * @throws OpsCrewError `INVALID_INPUT` with what the host can't have, before anything is written.
 */
export function validOnHost(
  plan: DeployPlan,
  command: string,
): { plan: DeployPlan; line?: string } {
  const [issue] = hostIssues(plan);
  if (issue === undefined) return { plan };
  if (fieldOf(issue) === "target.access") {
    const onServer = deployedOnServer(plan);
    if (hostIssues(onServer).length === 0) {
      return {
        plan: onServer,
        line: `The deploys run on your server (environment.runner: server): ${displayNameOf(plan.cicd)}'s own machines can't reach it over SSH behind the Cloudflare Tunnel.`,
      };
    }
  }
  throw hostRefusal(plan, issue, command, false);
}

/** What `--set` takes for each of the user's own fields. */
const SET_EXAMPLE: Record<string, string> = {
  "cicd.registryHost": "cicd.registryHost=<address>",
  "cicd.pool": "cicd.pool=<pool>",
  "cicd.runnerLabels": "cicd.runnerLabels=<label>,<label>",
};

/** The refusal of `issue`, what `plan`'s Git host can't have, with what to do instead. */
function hostRefusal(
  plan: DeployPlan,
  issue: Issue,
  command: string,
  adding: boolean,
): OpsCrewError {
  const name = displayNameOf(plan.cicd);
  // `cicd.runnerLabels.0` is one label of the field.
  const field = fieldOf(issue).replace(/^(cicd\.runnerLabels)\..+$/, "$1");
  const interview = command.replace("opscrew design", "opscrew interview");
  const refuse = (message: string, hint: string) =>
    new OpsCrewError("INVALID_INPUT", `${message} Nothing was written.`, { hint });
  const oneFile = `${name} runs one pipeline file per repository, and the first app's prod has it.`;
  switch (field) {
    case "app.key":
      return refuse(
        `OpsCrew can't deploy a second app of one repository on ${name} yet: ${oneFile}`,
        "Keep this app in a repository of its own, or keep the repository on GitHub.",
      );
    case "environment.name":
      return refuse(
        `OpsCrew can't deploy another environment than prod from a repository on ${name} yet: ${oneFile}`,
        "Deploy prod only, or keep the repository on GitHub.",
      );
    case "environment.previews":
      return refuse(
        `OpsCrew can't set up previews of pull requests for a repository on ${name} yet.`,
        "Do without previews, or keep the repository on GitHub.",
      );
    case "environment.runner":
      return refuse(
        `OpsCrew installs no runner for a repository on ${name}.${ownMachineField(plan.cicd.provider) === "runnerLabels" ? " A runner you already have goes in cicd.runnerLabels." : ownMachineField(plan.cicd.provider) === "pool" ? " An agent pool you already have goes in cicd.pool." : ""}`,
        adding
          ? `Run \`${command}\` again with \`--runner github\`: ${name}'s pipeline then deploys over SSH.`
          : `Set environment.runner to github and remove environment.runnerHost and environment.build in the plan file (${name}'s pipeline then deploys over SSH), then run \`${command}\` again.`,
      );
    case "cicd.registryHost":
    case "cicd.registry":
    case "cicd.pool":
    case "cicd.runnerLabels":
      return refuse(
        `OpsCrew can't plan this on ${name}: ${field} ${issue.message}.`,
        `Give it with \`${command} --set ${SET_EXAMPLE[field] ?? SET_EXAMPLE["cicd.registryHost"]}\`. OpsCrew's guide on ${name} says what it takes.`,
      );
    case "target.access":
      return refuse(
        `OpsCrew can't plan this on ${name}: ${field} ${issue.message}.`,
        `${adding ? `Run \`${command}\` again` : `Run \`${interview}\``} and choose DNS only or Cloudflare's proxy for how your server serves the site${adding ? "" : `, then run \`${command}\` again`}.`,
      );
    default:
      return refuse(
        `OpsCrew can't plan this on ${name}: ${field || "the plan"} ${issue.message}.`,
        `Change that answer with \`${interview}\`, or the field in the plan file, then run \`${command}\` again. OpsCrew's guide on ${name} says what works there.`,
      );
  }
}

/** The plan's fields a new environment's own answers decide, besides its Git host's. */
const ANSWERED_FIELDS = new Set([
  "app.key",
  "environment.name",
  "environment.previews",
  "environment.runner",
  "target.access",
]);

/**
 * Stops `opscrew env add` when the Git host of `fields` can't have the environment, before it has a
 * plan: the plan schema's rules, asked about `like` (a plan of the same app) with the
 * environment's own answers, on a server. With `registry`, the fields `--set` gives are checked too.
 */
export function requireHostTakes(
  like: DeployPlan,
  fields: GitHostFields,
  input: {
    environment: NonNullable<DeployPlan["environment"]>;
    tunnel: boolean;
    registry: boolean;
    command: string;
  },
): void {
  const target = OwnTargetSchema.parse({
    provider: "own",
    mode: "vps-compose",
    arch: "amd64",
    access: input.tunnel ? "tunnel" : "public",
  });
  const asked = (plan: DeployPlan) =>
    hostIssues(plan).find((issue) => {
      const field = fieldOf(issue);
      return (
        ANSWERED_FIELDS.has(field) ||
        (input.registry && ["cicd.registryHost", "cicd.registry", "cicd.pool"].includes(field))
      );
    });
  const plan = planOnGitHost({ ...like, target, environment: input.environment }, fields);
  const issue = asked(plan);
  if (issue === undefined) return;
  // Design moves the deploys to the server for a tunnel (`validOnHost`).
  if (fieldOf(issue) === "target.access" && asked(deployedOnServer(plan)) === undefined) return;
  throw hostRefusal(plan, issue, input.command, true);
}
