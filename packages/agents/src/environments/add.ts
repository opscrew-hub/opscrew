import { randomInt } from "node:crypto";
import { rm } from "node:fs/promises";
import {
  ensureStateDir,
  errorMessage,
  OpsCrewError,
  type ProjectPaths,
  toPosixRelative,
  upperFirst,
} from "@opscrew/core";
import { isOwnSwarmPlan, tunnelMode } from "@opscrew/iac-templates";
import {
  cloudflareEdgeCoverage,
  type DeployPlan,
  environmentsOf,
  isManagedCloudProvider,
  isServerlessProvider,
  isServerlessTarget,
  likelyCloudflareZone,
  type ProjectFacts,
  previewEnvironmentOf,
  type Question,
  type QuestionId,
  type Requirements,
  readArtifact,
  readOptionalArtifact,
  type Site,
} from "@opscrew/plan-schema";
import { appFlag } from "../apps/choice";
import { requireUniqueNames } from "../apps/names";
import type { PhaseDeps } from "../context";
import { isNoImageHere, readOrigin } from "../design/git-host";
import { ownServerServing } from "../design/own";
import {
  type DesignResult,
  type RunDesignOptions,
  requireEnvironmentsGitHost,
  runDesign,
} from "../design/run";
import { requireNoUnmigratedRuntimeSwitch } from "../game-migrate/guard";
import { answersToRequirements } from "../interview/answers";
import { hasFollowUps, splitFollowUps } from "../interview/follow-ups";
import {
  KUBERNETES_FIELDS,
  type KubernetesAnswers,
  type KubernetesInterviewOptions,
  type KubernetesQuestion,
  kubernetesAnswers,
  recordKubernetesAnswers,
} from "../interview/kubernetes";
import {
  answersToOwnServer,
  answersToSharedServer,
  askServerQuestions,
  type OwnServerAnswers,
  portNote,
  recordOwnServerAnswers,
  recordSharedServerAnswers,
  SERVER_FIELDS,
  type ServerQuestion,
} from "../interview/own-server";
import {
  PORTAINER_FIELDS,
  type PortainerAnswers,
  type PortainerInterviewOptions,
  type PortainerQuestion,
  recordPortainerAnswers,
} from "../interview/portainer";
import { buildQuestions, type InterviewAnswers } from "../interview/questions";
import { portainerAnswers } from "../interview/run";
import { readKubernetesConnection } from "../kubernetes/record";
import { requireNoPreviewsBesideProd } from "../previews/gate-neighbours";
import { originTlsHostnames } from "../provision/origin-tls";
import type { OwnServerServices } from "../provision/types";
import { listRunnerHosts } from "../runners/machine";
import {
  gitClient,
  readOwnServer,
  readPortainerConnection,
  readServerAddresses,
  type SharesReference,
  sameIp,
  serverlessName,
} from "../shared";
import { promotesNothing } from "../shared/git-platform";
import { refuseMailServer } from "../shared/mail-server";
import { managedCloudName } from "../shared/managed-cloud";
import { inspectOwnServerForDesign } from "../shared/own-server-design";
import { type FirstApp, firstApp } from "../shares/first-app";
import { firstAppFolderNeeded, hasFirstAppFolder } from "../shares/reference";
import {
  type BranchMatches,
  branchRoleOf,
  builtOnPush,
  remoteEnvironmentBranches,
  requireBranch,
} from "./branches";
import { refuseClusterPromotion } from "./cluster-promotion";
import { baseAppNameFrom, environmentPaths } from "./paths";
import { addPreviewEnvironment } from "./previews";
import { readEnvironmentRequirements, writeEnvironmentRequirements } from "./requirements";
import { requireMachineFits, runnerChoice } from "./runner";
import { followedBranches, matchedBranches } from "./setup";
import { requireServerReleases } from "./source";

/**
 * What `opscrew env add` asks: the setup when the repository has a branch named like the
 * environment (FR-1537, asked on its own first), then the target, its size, hostname, deploy
 * source, runner (with the runner machine when the project has runner machines) and where the
 * image is built.
 */
export type EnvironmentQuestionId =
  | Extract<QuestionId, "provider" | "region" | "expectedMonthlyUsers" | "domain">
  | "setup"
  | "from"
  | "runner"
  | "runnerHost"
  | "build"
  | "cap"
  | "seed"
  | "lifetime"
  | "share"
  | "appZone";

/** One question of `opscrew env add` (same shape as a `Question`). */
export interface EnvironmentQuestion extends Omit<Question, "id"> {
  id: EnvironmentQuestionId;
}

/** Options of {@link addEnvironment}. */
export interface AddEnvironmentOptions {
  /**
   * Answers given up front (the CLI's flags, the MCP tool's input) by question id (`provider`,
   * `region`, `expectedMonthlyUsers`, `domain`, `from`, `runner`, `runnerHost`, `build`), and
   * `branch`, the branch it follows with `from: main` (default: design's, the repository's default
   * branch), with a server's `server.*`, a Portainer's `portainer.*` or a Kubernetes cluster's
   * `kubernetes.*` follow-ups. A question left out takes its default; `ask` is then not called, and no setup is guessed.
   */
  answers?: InterviewAnswers;
  /**
   * Asks the environment's questions interactively: first the setup on its own, when the
   * repository has a branch named like the environment, then the rest.
   */
  ask?: (questions: EnvironmentQuestion[]) => Promise<InterviewAnswers>;
  /**
   * Asks the follow-ups for a server the user owns, with prod's as the defaults, in rounds
   * (`askServerQuestions`).
   */
  askServer?: (questions: ServerQuestion[]) => Promise<InterviewAnswers>;
  /** Asks the follow-ups for a Portainer, with prod's as the defaults. */
  askPortainer?: (questions: PortainerQuestion[]) => Promise<InterviewAnswers>;
  /** Asks the follow-ups for a Kubernetes cluster, with prod's as the defaults. */
  askKubernetes?: (questions: KubernetesQuestion[]) => Promise<InterviewAnswers>;
  /** How OpsCrew finds the user's kubeconfig (tests). */
  kubeconfig?: KubernetesInterviewOptions["config"];
  /** How OpsCrew reaches a Portainer (as for `opscrew interview`). */
  portainer?: PortainerInterviewOptions;
  /**
   * Design's choices: the option (the server's size), a catalogue, the server's inspection (by
   * default a server the user owns is inspected over SSH first, as for `opscrew design`).
   */
  design?: Omit<RunDesignOptions, "environment">;
  /**
   * A server the user owns: `--host-key` for its first connection when nobody can confirm it, and
   * its shell and host adapter (fakes in tests).
   */
  ownServer?: { hostKey?: string; services?: OwnServerServices };
  /**
   * A preview environment (`--previews`, one per app): its answers are then `provider` (Hetzner,
   * DigitalOcean or `own`), `region`, `cap` (3 by default) or `size` (a server type, whose memory
   * gives the cap; it wins over `cap`), `domain` (the preview domain, a Cloudflare zone of its
   * own: previews are `pr-<number>-<random>.<domain>`; no default), `seed` (a command, `none` or
   * `false` for none; the detected one by default), `lifetime` (days, 7 by default) and a server's
   * `server.*` follow-ups. See `addPreviewEnvironment`.
   */
  previews?: boolean;
  /**
   * With `previews`, `--share-server <env>`: the previews run on that environment's server instead
   * of one of their own (spec.md US9), the scripted opt-in; the warning is printed. Interactively,
   * "Where should previews run?" offers each eligible environment's server, with a confirmation.
   */
  shareServer?: string;
  /**
   * With `previews` and a preview domain below the app's Cloudflare zone, `--app-zone`: the
   * scripted opt-in to previews there (spec.md US10); the warning about ACM and cookies is
   * printed. Interactively, such a domain asks a confirmation that defaults to no instead.
   */
  appZone?: boolean;
  /**
   * Draws a whole number below `max` for the random part of the suggested hostname (default:
   * node's `crypto.randomInt`).
   */
  randomInt?: (max: number) => number;
}

/** What {@link addEnvironment} wrote: the environment's requirements, and its design. */
export interface AddEnvironmentResult {
  requirements: Requirements;
  /** The design, whose chosen option has the environment's monthly cost. */
  design: DesignResult;
}

/** The characters of a suggested hostname's random part. */
const RANDOM_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** How many random characters a suggested hostname has (research R6). */
const RANDOM_LENGTH = 10;

/**
 * True when a new environment's name stays unlisted: the app runs on a server behind a Cloudflare
 * Tunnel, or behind Cloudflare's proxy with a Cloudflare origin certificate
 * (`originTlsHostnames`), so Cloudflare serves a name one level below the zone with its own
 * certificate. A site's custom domain, or the user's own proxy in a Portainer, gets a public
 * certificate of its own.
 */
function hidesNames(prodPlan: DeployPlan): boolean {
  return (
    !isServerlessTarget(prodPlan.target) &&
    (tunnelMode(prodPlan) || originTlsHostnames(prodPlan).length > 0)
  );
}

/**
 * What the suggested hostname means for who can find it: a random name nobody finds without the
 * link ({@link hidesNames}), or a name public certificate logs list.
 */
function hostnameNote(prodPlan: DeployPlan): string {
  return hidesNames(prodPlan)
    ? "A random name, which nobody finds without the link: behind Cloudflare's proxy it stays out of public certificates once its Cloudflare origin certificate is in place."
    : "It gets a certificate of its own, and public certificate logs list every such name, so anyone can find it.";
}

/**
 * The default hostname of the environment `name`: where the app's names stay unlisted
 * ({@link hidesNames}), `<name>-<random>.<zone>` with {@link RANDOM_LENGTH} characters of
 * `[a-z0-9]` drawn with `randomInt`; otherwise `<name>.<domain>`, or, where Cloudflare's free
 * certificate would not cover that name, the one-level name it suggests (`staging-shop.example.com`).
 */
function defaultHostname(
  name: string,
  base: Requirements,
  prodPlan: DeployPlan,
  random: (max: number) => number,
): string | undefined {
  const { domain } = base;
  if (domain === undefined) return undefined;
  // For prod, never fabricate a `prod.` prefix: use the base domain only when free, else ask.
  if (name === "prod") return prodPlan.dns.domain === domain ? undefined : domain;
  if (hidesNames(prodPlan)) {
    let part = "";
    for (let i = 0; i < RANDOM_LENGTH; i++) {
      part += RANDOM_CHARACTERS[random(RANDOM_CHARACTERS.length)];
    }
    return `${name}-${part}.${prodPlan.dns.zone ?? likelyCloudflareZone(domain)}`;
  }
  const hostname = `${name}.${domain}`;
  if (base.dnsProvider !== "cloudflare") return hostname;
  return cloudflareEdgeCoverage(hostname, likelyCloudflareZone(domain))?.suggestion ?? hostname;
}

/**
 * The questions of `opscrew env add <name>`: only the environment's own. Its target (prod's by
 * default, this computer for `dev`), the region for a cloud server, its size (the expected users,
 * the fewest by default), its hostname (`defaultHostname`, drawn with `randomInt`, by default
 * node's), how it gets new versions (from main by
 * default, or promoted from an existing environment) and where its deploy job runs (GitHub's
 * machines by default), with the project's `runnerHosts` (its runner machines' names) a runner
 * machine too and the question which one, and where its image is built. A setup chosen first
 * gives `from` its default and `branch`, the branch it follows from main. With `promotes` false (the
 * Git host's pipelines promote nothing), only main is offered.
 */
export function environmentQuestions(
  name: string,
  context: {
    prodPlan: DeployPlan;
    base: Requirements;
    environments: readonly string[];
    runnerHosts?: readonly string[];
    from?: string;
    branch?: string;
    promotes?: boolean;
    randomInt?: (max: number) => number;
  },
  facts: ProjectFacts,
): EnvironmentQuestion[] {
  const { prodPlan, base, environments } = context;
  const machines = context.runnerHosts ?? [];
  const interview = buildQuestions(facts, base);
  const asked = (id: QuestionId) => interview.find((q) => q.id === id) as Question;
  const provider = asked("provider");
  const { default: _baseDomainDefault, ...domainQuestion } = asked("domain");
  const hostname = defaultHostname(name, base, prodPlan, context.randomInt ?? randomInt);
  return [
    {
      // The interview's targets, this computer among them.
      ...provider,
      id: "provider",
      prompt: `Where should the ${name} environment run?`,
      // Among AWS, Azure and Google Cloud only prod's own.
      options: (provider.options ?? []).filter(
        ({ value }) => !isManagedCloudProvider(value) || value === prodPlan.target.provider,
      ),
      // A site's environments run where prod does.
      default:
        name === "dev" && !isServerlessProvider(prodPlan.target.provider)
          ? "localhost"
          : prodPlan.target.provider,
    },
    { ...asked("region"), id: "region" },
    {
      ...asked("expectedMonthlyUsers"),
      id: "expectedMonthlyUsers",
      prompt: `How many people will use the ${name} environment each month?`,
      help: "It decides the server size. An environment for trying changes usually needs the smallest.",
      default: "<1k",
    },
    {
      ...domainQuestion,
      id: "domain",
      prompt: `Which hostname should the ${name} environment use?`,
      help: `Its own: no other environment may use it. Not used on this computer, which has its own .localhost address.${hostname === undefined ? "" : ` ${hostnameNote(prodPlan)}`}`,
      ...(hostname === undefined ? {} : { default: hostname }),
    },
    {
      id: "from",
      prompt: `How should the ${name} environment get new versions?`,
      kind: "single-select",
      options: [
        {
          value: "main",
          label: upperFirst(
            builtOnPush(context.branch ?? prodPlan.cicd.branch, isOwnSwarmPlan(prodPlan)),
          ),
        },
        ...(context.promotes === false ? [] : environments).map((source) => ({
          value: source,
          label: `Promoted from ${source}`,
          hint: `deployed only by \`opscrew promote\`, with exactly the image ${source} runs`,
        })),
      ],
      default: context.from ?? "main",
      required: true,
    },
    {
      id: "runner",
      prompt: `Where should the ${name} environment's deploy job run?`,
      kind: "single-select",
      options: [
        { value: "github", label: "On GitHub's machines", hint: "as for prod today" },
        {
          value: "server",
          label: "On a runner on the server",
          hint: "a server OpsCrew creates or your own; GitHub then never connects to it over SSH",
        },
        { value: "local", label: "On a runner on this computer", hint: "this computer only" },
        {
          value: "none",
          label: "Nowhere: I release it from my own computer",
          hint: "no pipeline deploys, and its deploy secrets stay on its server; one server with this app alone on it",
        },
        ...(machines.length > 0
          ? [
              {
                value: "host",
                label: "On a runner machine of yours",
                hint: "a machine you added with `opscrew runner host add`; it deploys to the server over SSH",
              },
            ]
          : []),
      ],
      default: "github",
      required: true,
    },
    // Optional, with no default: `runnerChoice` fills them in (the only machine, GitHub's
    // machines), so answering github never asks for a machine.
    ...(machines.length > 0
      ? [
          {
            id: "runnerHost",
            prompt: `Which runner machine should run the ${name} environment's jobs?`,
            help: "Only when its deploy job runs on a runner machine; with one machine, that one.",
            kind: "single-select",
            options: machines.map((machine) => ({ value: machine, label: machine })),
            required: false,
          } satisfies EnvironmentQuestion,
        ]
      : []),
    {
      // Offered with every target: a runner machine, or this computer with its own runner.
      id: "build",
      prompt: `Where should the ${name} environment's image be built?`,
      help: "On its own runner only with a runner machine of the server's CPU, or with this computer's runner; GitHub's machines otherwise.",
      kind: "single-select",
      options: [
        { value: "github", label: "On GitHub's machines", hint: "as for prod" },
        {
          value: "runner",
          label: "On its own runner",
          hint: "a runner machine or this computer's runner; never the server's",
        },
      ],
      required: false,
    },
  ];
}

/** `given` over the defaults of `questions`: each default fills what `given` leaves out. */
export function answersWithDefaults(
  questions: readonly EnvironmentQuestion[],
  given: InterviewAnswers,
): InterviewAnswers {
  return {
    ...Object.fromEntries(
      questions.flatMap((q) => (q.default === undefined ? [] : [[q.id, q.default]])),
    ),
    ...given,
  };
}

/** The answer `id` as trimmed text, `undefined` when not text. */
function text(answers: InterviewAnswers, id: string): string | undefined {
  const value = answers[id];
  return typeof value === "string" ? value.trim() : undefined;
}

/** How a site is served on this computer: the framework's own dev server, or the folder as it is. */
function devServer(site: Site): string {
  if (site.tool === "hugo") return "the framework's own dev server (`hugo server`)";
  if (site.tool === "node") {
    return `the framework's own dev server (\`${site.packageManager ?? "npm"} run dev\`)`;
  }
  return `any static file server for ${site.outputDir}`;
}

/**
 * The environments of a site (FR-1609, FR-1611): each runs on prod's server-less target, and none
 * on one while prod runs elsewhere. On Cloudflare's hosting each gets its own Worker and hostname;
 * GitHub Pages publishes one site per repository, so a site there has prod only; and the local copy
 * of a site is its framework's own dev server, never a localhost environment.
 * @throws OpsCrewError `PHASE_PRECONDITION` or `INVALID_INPUT` saying why and what to do instead;
 * nothing is written.
 */
function requireSiteTarget(
  name: string,
  prodPlan: DeployPlan,
  target: string | undefined,
  app: string,
): void {
  const prod = prodPlan.target;
  const add = `opscrew env add ${name}${app}`;
  if (!isServerlessTarget(prod)) {
    if (!isServerlessProvider(target)) return;
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The ${name} environment cannot be a site on ${serverlessName(target)} while prod is not one: an app's environments are all sites on prod's target, or none is. Nothing was written.`,
      {
        hint: `Give ${name} a server, your Portainer or this computer, or move prod to ${serverlessName(target)} first (\`opscrew interview${app}\`, then \`opscrew design${app}\`).`,
      },
    );
  }
  const site = serverlessName(prod.provider);
  if (target === "localhost") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A copy of a site on ${site} on this computer is ${devServer(prod.site)}, so OpsCrew sets up no localhost environment for it. Nothing was written.`,
      {
        hint:
          prod.provider === "github-pages"
            ? `Run it in ${prodPlan.app.buildContext} for a local copy.`
            : `Run it in ${prodPlan.app.buildContext} for a local copy, or add the environment on Cloudflare's hosting: \`${add} --target cloudflare-workers\`.`,
      },
    );
  }
  if (prod.provider === "github-pages") {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `GitHub Pages publishes one site per repository, and prod is that site, so the ${name} environment cannot have one of its own. Nothing was written.`,
      {
        hint: `Keep the site in prod only, or move it to Cloudflare's hosting, where each environment has its own Worker and hostname: \`opscrew interview${app}\` (Cloudflare, no server), then \`opscrew design${app}\` and \`${add}\`.`,
      },
    );
  }
  if (target !== undefined && target !== prod.provider) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `Every environment of a site on ${site} runs there too, each with its own Worker and hostname, so the ${name} environment cannot run on ${target}. Nothing was written.`,
      { hint: `Run \`${add} --target ${prod.provider}\`, or leave --target out: it is prod's.` },
    );
  }
}

/** The deploy source answered, checked against the app's environments. */
function deploySourceOf(
  answers: InterviewAnswers,
  environments: readonly string[],
): NonNullable<DeployPlan["environment"]>["deploySource"] {
  const from = text(answers, "from")?.toLowerCase();
  if (from === undefined || (from !== "main" && !environments.includes(from))) {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `from must be main or one of the app's environments (${environments.join(", ")}), not ${JSON.stringify(String(answers.from ?? ""))}.`,
      { hint: "Answer main, or the environment whose releases this one takes." },
    );
  }
  return from === "main" ? { from: "main" } : { from: "promote", source: from };
}

/** FR-1537's proposal for a new environment named like a branch of the repository. */
interface BranchProposal {
  /** The repository's branches named like environments. */
  matches: BranchMatches;
  /** The branch named like this environment (`develop` for dev). */
  branch: string;
  /** Promotion first: the app's dev environment, which a new staging is promoted from. */
  source?: string;
}

/**
 * The proposal for the environment `name` when it is named like an environment of FR-1537 (`dev`,
 * `staging`, …) and the repository on GitHub has a branch named like it; else none. When git
 * cannot read the remote's branches, OpsCrew says so and proposes nothing.
 */
async function branchProposal(
  deps: PhaseDeps,
  name: string,
  environments: readonly string[],
): Promise<BranchProposal | undefined> {
  const role = branchRoleOf(name);
  if (role === undefined) return undefined;
  let matches: BranchMatches;
  try {
    matches = await remoteEnvironmentBranches(gitClient(deps));
  } catch (error) {
    deps.reporter.warn(
      `OpsCrew could not read your repository's branches on GitHub, so it proposes no setup for the ${name} environment: ${errorMessage(error)}`,
    );
    return undefined;
  }
  const branch = matches[role];
  if (branch === undefined) return undefined;
  const source =
    role === "staging" ? environments.find((env) => branchRoleOf(env) === "dev") : undefined;
  return { matches, branch, ...(source !== undefined ? { source } : {}) };
}

/**
 * The setup question of `opscrew env add <name>` with a {@link BranchProposal} (FR-1537): promotion
 * first (preselected), where only the first environment follows a branch, `trunk`, or each
 * environment following its own branch.
 */
function setupQuestion(
  name: string,
  proposal: BranchProposal,
  prodPlan: DeployPlan,
): EnvironmentQuestion {
  const trunk = prodPlan.cicd.branch;
  const built = (from: string) => `${name} is ${builtOnPush(from, isOwnSwarmPlan(prodPlan))}`;
  const { matches, branch, source } = proposal;
  return {
    id: "setup",
    prompt: `Your repository has branches named like environments (${matchedBranches(matches)}). How should your environments get new versions?`,
    kind: "single-select",
    options: [
      {
        value: "promotion",
        label: "Promotion first: one image moves dev → staging → prod (recommended)",
        hint:
          source !== undefined
            ? `${name} is promoted from ${source}, with exactly the image ${source} runs`
            : `${built(trunk)}, and the environments after it are promoted with exactly the image it ran`,
      },
      {
        value: "branches",
        label: `Each environment follows its own branch (${followedBranches(matches, trunk)})`,
        hint: `${built(branch)}; each branch builds its own image`,
      },
    ],
    default: "promotion",
    required: true,
  };
}

/** The deploy source (`from`) and branch the answered setup gives; none without an answer. */
function setupDefaults(
  setup: string | undefined,
  proposal: BranchProposal,
): { from?: string; branch?: string } {
  if (setup === undefined) return {};
  if (setup === "branches") return { from: "main", branch: proposal.branch };
  if (setup === "promotion") return { from: proposal.source ?? "main" };
  throw new OpsCrewError("INVALID_INPUT", "setup must be promotion or branches.", {
    hint: "Answer promotion (one image moves dev → staging → prod) or branches (each environment follows its own branch).",
  });
}

/** What `opscrew env add` reads before it asks anything. */
export interface AddContext {
  /** The new environment's name. */
  name: string;
  /** The app's environments. */
  environments: string[];
  /** The app's flag in the commands OpsCrew names (`appFlag`). */
  app: string;
  /** Paths of the reference environment (`prod` when it exists, else the first environment). */
  prodPaths: ProjectPaths;
  /** Reference plan (`prod`'s when it exists, else the first environment's). */
  prodPlan: DeployPlan;
  /** True when `prod` already exists (`prodPlan` is `prod`'s own plan). */
  hasProd: boolean;
  /** The app's base name (without `-<env>`). */
  baseAppName: string;
  /** Base answers (`opscrew/requirements.yaml`). */
  base: Requirements;
  facts: ProjectFacts;
}

/**
 * The new environment's name, the app's environments and reference plan (`prod`'s when it exists,
 * else the first existing environment's), base answers and facts, once the name is free: not one
 * of the app's environments (including `prod` when it already exists), and no other app's or
 * environment's name (FR-1615).
 * @throws OpsCrewError `INVALID_INPUT` when `prod` already exists, `PHASE_PRECONDITION` when the
 * environment exists or the app has no environment yet.
 */
async function addContext(deps: PhaseDeps): Promise<AddContext> {
  const { paths } = deps;
  const name = paths.environment;
  const environments = await environmentsOf(paths.root, paths.app);
  const app = await appFlag(paths.root, paths.app);
  if (name === "prod" && environments.includes("prod")) {
    throw new OpsCrewError("INVALID_INPUT", "prod is the app's first environment already.", {
      hint: "Give the new environment another name, for example staging or dev.",
    });
  }
  if (environments.includes(name)) {
    throw new OpsCrewError("PHASE_PRECONDITION", `The app already has a ${name} environment.`, {
      hint: `Run \`opscrew design${app} --env ${name}\` to design it again, or \`opscrew env remove ${name}${app}\` first.`,
    });
  }
  const referenceEnv = environments.includes("prod") ? "prod" : environments[0];
  const referencePaths =
    referenceEnv === undefined ? undefined : environmentPaths(paths, referenceEnv);
  const referencePlan =
    referencePaths === undefined
      ? undefined
      : await readOptionalArtifact("plan", referencePaths.files.plan);
  if (referenceEnv === undefined || referencePlan === undefined || referencePaths === undefined) {
    throw new OpsCrewError(
      "PHASE_PRECONDITION",
      `The app has no environment yet, so there is no existing plan to add ${name} beside.`,
      {
        hint: `Run \`opscrew design${app}\` (or \`opscrew design${app} --env ${name}\`) first, then add another environment.`,
      },
    );
  }
  refuseMailServer(
    referencePlan,
    "opscrew env add",
    "opscrew/declared.yaml names one mail server, which every environment would be",
    "Set another mail server up from a repository of its own.",
  );
  const hasProd = referenceEnv === "prod";
  const baseAppName = baseAppNameFrom(referencePlan, referenceEnv);
  const appName = name === "prod" ? baseAppName : `${baseAppName}-${name}`;
  // No other app or environment of the repository may have its names (FR-1615).
  await requireUniqueNames(
    paths,
    {
      ...(paths.app === undefined ? {} : { app: paths.app }),
      environment: name,
      name: appName,
    },
    `Give the environment another name, then run \`opscrew env add <name>${app}\` again.`,
  );
  const base = await readArtifact("requirements", paths.files.shared.requirementsBase);
  const { facts } = await readArtifact("architecture", paths.files.architecture);
  return {
    name,
    environments,
    app,
    prodPaths: referencePaths,
    prodPlan: referencePlan,
    hasProd,
    baseAppName,
    base,
    facts,
  };
}

/**
 * `opscrew env add <name>` for the environment `deps.paths` belong to: asks only its own questions
 * ({@link environmentQuestions}, defaults filling what `answers` leaves out), with prod's
 * connection as the default for a server the user owns or a Portainer and the interview's
 * follow-ups for another one. When prod is a second app on the server OpsCrew created for another
 * app (`own.shares`), the default is that server again, with prod's reference: the environment
 * becomes one more app there, with its own login, deploy key, hostname and record (with the
 * server's facts in place of the first app's folder, or without that folder here, it stops).
 * Checks its runner (`runnerChoice`: a runner machine of the project with the server's CPU when it
 * builds there, never the environment's own server) and the branch it follows (`requireBranch`). An
 * environment named like a branch of the repository (FR-1537: `develop` for dev) gets the setup
 * question first in an interactive run, promotion first preselected, and in a script a note
 * naming the branches, the answers deciding. Writes its own
 * answers (only those that differ from prod's) and how OpsCrew reaches its server; inspects a
 * server the user owns over SSH, as `opscrew design` does; then designs it (`runDesign`, which
 * shows its monthly cost). Nothing is written when an answer is invalid or the repository's Git
 * host can't have the environment (`requireEnvironmentsGitHost`), apart from a runner machine that
 * does not fit the user's own server, which only its inspection shows.
 * @throws OpsCrewError `INVALID_INPUT` for prod or an invalid answer, `PHASE_PRECONDITION` when
 * the environment exists or prod's plan, whose app name it is named after (`<app>-<env>`), does
 * not yet.
 */
export async function addEnvironment(
  deps: PhaseDeps,
  options: AddEnvironmentOptions = {},
): Promise<AddEnvironmentResult> {
  const context = await addContext(deps);
  await requireNoUnmigratedRuntimeSwitch(
    { paths: context.prodPaths, runner: deps.runner },
    context.prodPlan,
    `opscrew env add ${context.name}`,
  );
  if (options.previews === true) return addPreviewEnvironment(deps, context, options);
  const { paths } = deps;
  const { name, environments, app, prodPaths, prodPlan, base, facts } = context;
  const runnerHosts = (await listRunnerHosts(deps)).map((machine) => machine.name);
  const ask = options.answers === undefined ? options.ask : undefined;
  const proposal = await branchProposal(deps, name, environments);
  const onHost = (await readOrigin(deps)).found?.platform.cicdProvider ?? prodPlan.cicd.provider;
  const promotes =
    promotesNothing(onHost, name, "prod") === undefined &&
    prodPlan.target.provider !== "kubernetes";
  // Interactive: the setup first, whose answer gives the deploy source's default and the branch.
  // Where nothing is promoted, each environment follows its own branch.
  const chosen =
    ask !== undefined && proposal !== undefined
      ? setupDefaults(
          promotes
            ? text(await ask([setupQuestion(name, proposal, prodPlan)]), "setup")
            : "branches",
          proposal,
        )
      : {};
  const questions = environmentQuestions(
    name,
    {
      prodPlan,
      base,
      environments,
      runnerHosts,
      promotes,
      ...chosen,
      ...(options.randomInt !== undefined ? { randomInt: options.randomInt } : {}),
    },
    facts,
  );
  const given = options.answers ?? (ask === undefined ? {} : await ask(questions));
  const answers = answersWithDefaults(questions, given);
  // A hostname given (`--hostname`, or the user's answer) wins; the suggested one is said.
  const suggested = questions.find((q) => q.id === "domain")?.default;
  if (
    text(given, "domain") === undefined &&
    typeof suggested === "string" &&
    text(answers, "provider") !== "localhost"
  ) {
    deps.reporter.info(
      `The ${name} environment's hostname is ${suggested}. ${hostnameNote(prodPlan)}`,
    );
  }

  let server = splitFollowUps(answers, "server", SERVER_FIELDS);
  const portainerSplit = splitFollowUps(server.rest, "portainer", PORTAINER_FIELDS);
  const kubernetesSplit = splitFollowUps(portainerSplit.rest, "kubernetes", KUBERNETES_FIELDS);
  const {
    from: _from,
    branch: _branch,
    runner: _runner,
    runnerHost: _runnerHost,
    build: _build,
    ...rest
  } = kubernetesSplit.rest;
  const target = typeof rest.provider === "string" ? rest.provider.trim().toLowerCase() : undefined;
  requireSiteTarget(name, prodPlan, target, app);
  const requirements = answersToRequirements(rest, {
    now: deps.clock.now(),
    facts,
    previous: base,
  });
  const deploySource = deploySourceOf(answers, environments);
  if (deploySource.from === "promote") {
    const { source } = deploySource;
    const cloud = managedCloudName(requirements.provider);
    if (cloud !== undefined) {
      throw new OpsCrewError(
        "INVALID_INPUT",
        `OpsCrew can't deploy ${name} with ${source}'s releases on ${cloud}. Nothing was changed.`,
        { hint: "Deploy it from a branch of its own (--from main --branch <branch>)." },
      );
    }
    if (requirements.provider === "kubernetes") refuseClusterPromotion(name, source);
    const { plan } = environmentPaths(paths, source).files;
    requireServerReleases(await readArtifact("plan", plan), name, source);
  }
  // A branch given up front must go with main; the setup's goes when the answer promotes instead.
  const explicit = text(given, "branch") || undefined;
  if (explicit !== undefined && deploySource.from === "promote") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `A branch goes with from main: the ${name} environment would be promoted from ${deploySource.source}, so no push builds it.`,
      { hint: "Leave the branch out, or have the environment built from main (--from main)." },
    );
  }
  const wanted = deploySource.from === "main" ? (explicit ?? chosen.branch) : undefined;
  if (ask === undefined && proposal !== undefined) {
    const how =
      deploySource.from === "main"
        ? `is ${builtOnPush(wanted ?? prodPlan.cicd.branch, isOwnSwarmPlan(prodPlan), text(answers, "runner") === "none")}`
        : `is promoted from ${deploySource.source}`;
    const instead =
      deploySource.from === "main" && wanted !== proposal.branch
        ? ` To have it follow ${proposal.branch}, add --branch ${proposal.branch}.`
        : "";
    deps.reporter.info(
      `Your repository has branches named like environments: ${matchedBranches(proposal.matches)}. In a script OpsCrew guesses nothing, so the flags decide: the ${name} environment ${how}.${instead}`,
    );
  }
  const runnerHost = text(answers, "runnerHost");
  const build = text(answers, "build");
  const runner = await runnerChoice(
    paths,
    {
      runner: text(answers, "runner") ?? "",
      ...(runnerHost !== undefined ? { runnerHost } : {}),
      ...(build !== undefined ? { build } : {}),
    },
    { provider: requirements.provider, deploySource },
  );
  // Without a pipeline a release reads the deploy secrets from the server (feature 123).
  const environment = {
    deploySource,
    ...runner,
    ...(runner.runner === "none" ? { secrets: "server" as const } : {}),
  };
  // What the Git host can't have, and what it needs, before anything is asked, reached or written.
  const requireGitHost = (tunnel: boolean) =>
    requireEnvironmentsGitHost(deps, {
      requirements,
      like: prodPlan,
      environment,
      tunnel,
      setFlags: options.design?.setFlags,
      command: `opscrew env add ${name}${app}`,
    });
  await requireGitHost(false);
  // A server OpsCrew creates is amd64; the user's own server is checked once it is inspected.
  if (requirements.provider !== "own") {
    await requireMachineFits(paths, runner, { provider: requirements.provider, arch: "amd64" });
  }
  const branch =
    wanted === undefined
      ? undefined
      : await requireBranch(paths, gitClient(deps), wanted, runner.runner === "none");
  const cloudflareDomain =
    requirements.dnsProvider === "cloudflare" && requirements.domain !== undefined;
  const domain = requirements.domain === undefined ? {} : { domain: requirements.domain };

  // Never default prod to another environment's own server (it may host previews or test data).
  const prodOwn =
    requirements.provider === "own" && name !== "prod" ? await readOwnServer(prodPaths) : undefined;
  let ownServer: OwnServerAnswers | undefined;
  // On the server of another app (prod's by default when prod shares one): one more app there.
  let shared: { ref: SharesReference; first: FirstApp } | undefined;
  if (requirements.provider === "own") {
    const context = {
      ...(prodOwn ? { previous: prodOwn } : {}),
      cloudflareDomain,
      ...domain,
      root: paths.root,
      env: deps.env,
    };
    if (!hasFollowUps(server) && options.askServer !== undefined) {
      server = splitFollowUps(
        await askServerQuestions(options.askServer, context),
        "server",
        SERVER_FIELDS,
      );
    }
    // Prod's server again with prod's reference, or the server's facts as the answer: the facts
    // name no folder to read.
    const prodShares = prodOwn?.shares;
    const ref =
      !hasFollowUps(server) && prodShares !== undefined && "facts" in prodShares
        ? prodShares
        : await answersToSharedServer(server, context);
    if (ref !== undefined && !hasFirstAppFolder(ref)) {
      throw firstAppFolderNeeded(
        ref,
        "Another environment on the server this app shares",
        `Run \`opscrew env add ${name}${app}\` again with server.shares naming that app's repository folder on this computer, or give the environment a server of its own.`,
      );
    }
    if (ref !== undefined) shared = { ref, first: await firstApp(deps, ref) };
    else {
      ownServer = answersToOwnServer(server, context);
      const note = portNote(server, ownServer, context);
      if (note !== undefined) deps.reporter.info(note);
    }
    if (
      ownServer !== undefined &&
      ownServerServing({
        reachable: ownServer.reachable !== false,
        serve: ownServer.serve,
        requirements,
      }) === "tunnel"
    ) {
      await requireGitHost(true);
    }
    if (name === "prod") {
      await requireNotPreviewHost(paths, app, ownServer?.host, shared);
    }
  }
  let portainer: PortainerAnswers | undefined;
  if (requirements.provider === "portainer") {
    const previous = await readPortainerConnection(prodPaths);
    portainer = await portainerAnswers(deps, options, portainerSplit, {
      ...(previous ? { previous } : {}),
      cloudflareDomain,
      ...domain,
    });
    if (name === "prod") {
      await requireNoPreviewsBesideProd(paths, portainer, `opscrew env add prod${app}`);
    }
  }
  let kubernetes: KubernetesAnswers | undefined;
  if (requirements.provider === "kubernetes") {
    const previous = await readKubernetesConnection(prodPaths);
    kubernetes = await kubernetesAnswers(deps, kubernetesSplit, {
      ...(options.askKubernetes === undefined ? {} : { askKubernetes: options.askKubernetes }),
      ...(options.kubeconfig === undefined ? {} : { config: options.kubeconfig }),
      ...(previous === undefined ? {} : { previous }),
      cloudflareDomain,
      ...domain,
    });
  }

  await ensureStateDir(paths);
  if (ownServer !== undefined) await recordOwnServerAnswers(paths, ownServer, prodOwn);
  // Its own login there, with its own deploy key: prod's pinned host key is the server's.
  if (shared !== undefined) {
    const { login, hostKey } = shared.first;
    await recordSharedServerAnswers(
      paths,
      shared.ref,
      { ...login, hostKey: hostKey.fingerprint },
      undefined,
      prodOwn,
    );
  }
  if (portainer !== undefined) await recordPortainerAnswers(paths, portainer);
  if (kubernetes !== undefined) await recordKubernetesAnswers(paths, kubernetes);
  // When adding prod beside existing environments, snapshot each existing environment's effective
  // answers before rewriting opscrew/requirements.yaml, then re-write their overrides against the
  // new base so their effective requirements stay unchanged.
  const priorEnvironments =
    name === "prod"
      ? await Promise.all(
          environments.map(async (envName) => {
            const envPaths = environmentPaths(paths, envName);
            return { envPaths, requirements: await readEnvironmentRequirements(envPaths) };
          }),
        )
      : [];
  await writeEnvironmentRequirements(paths, requirements);
  for (const prior of priorEnvironments) {
    await writeEnvironmentRequirements(prior.envPaths, prior.requirements);
  }
  deps.reporter.success(
    `Wrote ${toPosixRelative(paths.root, paths.files.requirements)}: ${name === "prod" ? "prod's answers" : `the ${name} environment's own answers`}.`,
  );
  // A server the user owns is inspected before design, as `opscrew design` does (its size, the
  // apps on it, its CPU); the host key is confirmed at the first connection.
  const inspected =
    options.design?.ownServer ??
    (requirements.provider === "own"
      ? await inspectOwnServerForDesign(deps, {
          ...(options.ownServer?.hostKey !== undefined
            ? { hostKey: options.ownServer.hostKey }
            : {}),
          ...(options.ownServer?.services !== undefined
            ? { services: options.ownServer.services }
            : {}),
        })
      : undefined);
  if (requirements.provider === "own") {
    await requireMachineFits(paths, runner, {
      provider: "own",
      arch: inspected?.facts?.arch ?? "amd64",
    });
  }
  const design = await runDesign(deps, {
    ...options.design,
    ...(inspected !== undefined ? { ownServer: inspected } : {}),
    environment,
    ...(branch !== undefined ? { branch } : {}),
  }).catch(async (error: unknown) => {
    // Only the design shows that this computer can't build the image itself.
    if (name !== "prod" && isNoImageHere(error)) await rm(paths.files.requirements);
    throw error;
  });
  return { requirements, design };
}

/**
 * Refuses `opscrew env add prod` when the chosen own server (`host`, or `shared`'s login host) is
 * already the server this app's previews run on (their own server, or another environment's server
 * they share), preserving the invariant that previews never run beside `prod`.
 */
async function requireNotPreviewHost(
  paths: ProjectPaths,
  app: string,
  host: string | undefined,
  shared: { ref: SharesReference; first: FirstApp } | undefined,
): Promise<void> {
  const previewEnv = await previewEnvironmentOf(paths.root, paths.app);
  if (previewEnv === undefined) return;
  const previewPlan = await readOptionalArtifact(
    "plan",
    environmentPaths(paths, previewEnv).files.plan,
  );
  const hostEnv = previewPlan?.environment?.previews?.server?.environment ?? previewEnv;
  const hostPaths = environmentPaths(paths, hostEnv);
  const recordedOwn = await readOwnServer(hostPaths);
  const recordedAddr = (await readServerAddresses(hostPaths)).deployment;
  const candidates = [recordedOwn?.host, recordedAddr?.ipv4, recordedAddr?.ipv6].filter(
    (value): value is string => value !== undefined,
  );
  const chosenHost = host ?? shared?.first.login.host;
  const matchesHost =
    chosenHost !== undefined &&
    candidates.some(
      (existing) =>
        sameIp(existing, chosenHost) || existing.toLowerCase() === chosenHost.toLowerCase(),
    );
  const sharesPreviewHost =
    shared !== undefined &&
    shared.first.paths.root === paths.root &&
    shared.first.paths.app === paths.app &&
    shared.first.paths.environment === hostEnv;
  if (!matchesHost && !sharesPreviewHost) return;
  throw new OpsCrewError(
    "PHASE_PRECONDITION",
    `The previews of the ${previewEnv} environment run on ${hostEnv === previewEnv ? "that server" : `${hostEnv}'s server`}, and prod never runs beside previews. Nothing was changed.`,
    {
      hint: `Give prod a server of its own, or remove the previews first with \`opscrew env remove ${previewEnv}${app}\`, then run \`opscrew env add prod${app}\` again.`,
    },
  );
}
