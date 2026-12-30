import { basename, join } from "node:path";
import {
  ensureStateDir,
  errorMessage,
  exists,
  listText,
  OpsCrewError,
  type ProjectPaths,
  toPosixRelative,
} from "@opscrew/core";
import { detectProject, detectProjectDetails, normalizeAppDir } from "@opscrew/detect";
import {
  isServerlessProvider,
  MAIL_SERVER_ALONE,
  onOneServer,
  type ProjectFacts,
  type Question,
  type QuestionId,
  type Requirements,
  RequirementsSchema,
  readArtifact,
  readOptionalArtifact,
  writeArtifact,
} from "@opscrew/plan-schema";
import { cloudProvider, ordersInLocation, setsUpByHostPlan } from "@opscrew/providers";
import { appDetectOptions, runAnalyze } from "../analyze";
import { appFlag } from "../apps/choice";
import { recordedAppDir } from "../apps/record";
import type { PhaseDeps } from "../context";
import { readDeclared, withDeclaredFacts } from "../declared";
import { requireMailServerAlone, requireMailServerAvailable } from "../design/mail-server";
import { noWebCheckOf } from "../design/plan";
import { serverlessTargetsFor } from "../design/serverless";
import { defaultBranchOf, remoteEnvironmentBranches } from "../environments/branches";
import { setupNote } from "../environments/setup";
import { HOSTING_TOKEN_VAR, hostingReach, SFTP_KEY_VAR } from "../hosting/panels";
import { DEFAULT_CLOUD_PROVIDER, PORTAINER_TOKEN_VAR, providerFromTokens } from "../providers";
import {
  type AdoptedServer,
  adoptedAnswers,
  adoptsServers,
  type CreatedServer,
  createdAnswers,
  gitClient,
  hidePortainerAddress,
  type OwnServerConnection,
  type OwnShares,
  platformBesideGitHub,
  readAdoptedServer,
  readCreatedServer,
  readOwnServer,
  readPortainerConnection,
  recordAdoptedServer,
  recordCreatedServer,
  recordOwnServer,
  type SharesReference,
  serverlessName,
  setAsideServerAddresses,
} from "../shared";
import { runPhase } from "../shared/phase-status";
import { type FirstAppView, firstAppView } from "../shares/first-app";
import { type OwnFirstApp, ownFirstApp, recordOwnFirstApp } from "../shares/own-first-app";
import {
  answersToRequirements,
  resolveChosenProvider,
  skippedQuestionIdsForProvider,
  targetNeedsBudget,
} from "./answers";
import {
  applyComponentAnswers,
  buildComponentQuestions,
  type ComponentQuestion,
  hasComponentAnswers,
  hostedAdditions,
  keepsOwnStorage,
  splitComponentAnswers,
} from "./components";
import { hasFollowUps, isBlank, splitFollowUps } from "./follow-ups";
import {
  HOSTING_FIELDS,
  type HostingAnswers,
  type HostingQuestion,
  hostingAnswers,
  recordHostingAnswers,
} from "./hosting";
import {
  KUBERNETES_FIELDS,
  type KubernetesAnswers,
  type KubernetesInterviewOptions,
  kubernetesAnswers,
  recordKubernetesAnswers,
} from "./kubernetes";
import {
  ADOPTED_SERVER_FIELDS,
  type AdoptedServerContext,
  answersToAdoptedServer,
  answersToCreatedServer,
  answersToOrderedCreatedServer,
  answersToOwnServer,
  answersToSharedServer,
  askAdvancedServerQuestions,
  askCreatedServerQuestions,
  askEssentialServerQuestions,
  askServerQuestions,
  buildAdoptedServerQuestions,
  buildOrderedCreatedServerQuestions,
  CREATED_SERVER_FIELDS,
  type CreatedServerContext,
  ORDERED_CREATED_SERVER_FIELDS,
  type OwnServerAnswers,
  type OwnServerContext,
  portNote,
  recordOwnServerAnswers,
  recordSharedServerAnswers,
  SERVER_FIELDS,
  type ServerQuestion,
} from "./own-server";
import {
  answersToPortainer,
  buildPortainerQuestions,
  PORTAINER_FIELDS,
  type PortainerAnswers,
  type PortainerAnswersGiven,
  type PortainerContext,
  type PortainerInterviewOptions,
  type PortainerQuestion,
  portainerUrlAnswer,
  reachPortainer,
  recordPortainerAnswers,
} from "./portainer";
import {
  ADVANCED_QUESTION_IDS,
  type AdvancedConfirmQuestion,
  asksDataCriticality,
  buildQuestions,
  customizeAdvancedQuestion,
  defaultAdvancedAnswers,
  describesRoot,
  encryptDataQuestion,
  type InterviewAnswers,
  type InterviewContext,
  signingPublicLog,
} from "./questions";

export interface InterviewOptions {
  /**
   * Asks the questions interactively and returns the answers keyed by question id. The budget is
   * asked last, on its own, once the server's answers are known: not at all for a server another
   * of the user's apps runs on (FR-3026).
   */
  ask?: (questions: Question[]) => Promise<InterviewAnswers>;
  /**
   * Asks the follow-up questions for a server the user already has (`provider: own`) and returns
   * the answers keyed by question id (`server.host`, …). Called after `ask`, only for `own` and
   * only when `answers` holds no server answers, in rounds (`askServerQuestions`): which kind of
   * server; for one of the user's the address, whether it is at home, then the rest; for another
   * OpsCrew app's, that app's folder, app and environment. Also asks the follow-ups for a new
   * server OpsCrew creates on the user's own hardware (`askCreatedServerQuestions`): its address,
   * then its gateway and whether its network is at home, then the rest.
   */
  askServer?: (questions: ServerQuestion[]) => Promise<InterviewAnswers>;
  /**
   * Asks the questions about the app's components (keep each hosted service, each worker's
   * command when no convention gives one) and returns the answers keyed by question id
   * (`keepExternalServices.mongodb`, `workerCommands.bullmq`). Called after `ask`, so the hosted
   * services' questions can say what a bigger server would cost; only when `answers` holds none.
   */
  askComponents?: (questions: ComponentQuestion[]) => Promise<InterviewAnswers>;
  /**
   * Answers given up front (for example from `--answers <file>`); `ask` is then not called. May
   * include the server follow-ups as `server.host` keys or a nested `server:` mapping, and the
   * component answers as `keepExternalServices.<kind>` and `workerCommands.<worker>` keys or
   * nested mappings.
   */
  answers?: InterviewAnswers;
  /** Whether the internet reaches the server, as inspection suggests (the reachability default). */
  suggestedReachable?: boolean;
  /**
   * Asks the follow-up questions for an existing Portainer (`provider: portainer`) and returns the
   * answers keyed by question id (`portainer.url`, …). Called twice, only when `answers` holds no
   * Portainer answers: first for the address, then (once the certificate is confirmed and
   * Portainer listed its environments) for the rest.
   */
  askPortainer?: (questions: PortainerQuestion[]) => Promise<InterviewAnswers>;
  /**
   * Asks the follow-up questions for a hosting account (`provider: hosting`) and returns the
   * answers keyed by question id (`hosting.hostname`, …). Called once OpsCrew found the panel and
   * read the account's domains (or, for an SFTP host, before it reads the host's key), only when
   * `answers` holds no hosting answers.
   */
  askHosting?: (questions: HostingQuestion[]) => Promise<InterviewAnswers>;
  /**
   * Asks the follow-up questions for a Kubernetes cluster the user already runs (`provider:
   * kubernetes`) and returns the answers keyed by question id (`kubernetes.context`, …). Called
   * once with the contexts of the user's kubeconfig as choices, only when `answers` holds no
   * Kubernetes answers. The cluster itself is not contacted.
   */
  askKubernetes?: KubernetesInterviewOptions["askKubernetes"];
  /** How the interview finds and reads the user's kubeconfig (tests). */
  kubeconfig?: KubernetesInterviewOptions["config"];
  /**
   * How the interview reaches an existing Portainer: the adapter, the certificate confirmation
   * (the user's, never a model's) or a fingerprint given up front. The token comes only from
   * `PORTAINER_API_KEY`.
   */
  portainer?: PortainerInterviewOptions;
  /**
   * Whether the GitHub repository is private, when the caller knows it: the signing question says
   * what a private repository makes public, and without it says so conditionally.
   */
  repositoryPrivate?: boolean;
  /**
   * When true (`opscrew interview --advanced`), asks all target-relevant questions in their
   * natural order instead of pre-selecting defaults for advanced options.
   */
  advanced?: boolean;
  /**
   * Asks the single opt-in confirmation prompt ("Customize advanced options?") at the end of
   * default (non-advanced) interactive mode. Returning `true` immediately asks the skipped
   * advanced questions in the same session.
   */
  confirmAdvanced?: (question: AdvancedConfirmQuestion) => Promise<boolean>;
}

/** Questions asked before the deployment target is known. */
const STAGE1_IDS: ReadonlySet<QuestionId> = new Set(["appDir", "expectedMonthlyUsers", "provider"]);

/** Constructs an explicit `server.shares*` follow-up split from a recorded {@link SharesReference}. */
function sharesSplitFromPrevious(ref: SharesReference) {
  return splitFollowUps(
    {
      "server.shares": ref.root,
      ...(ref.app !== undefined ? { "server.shares-app": ref.app } : {}),
      "server.shares-env": ref.environment,
    },
    "server",
    SERVER_FIELDS,
  );
}

/** FR-1229: image retention is on by default and not asked; the interview shows it. */
export const IMAGE_RETENTION_NOTE =
  "After each healthy deploy OpsCrew keeps the newest 10 images in GitHub's container registry and deletes older ones, never the running or the previous one. To keep more, or to keep them all, change cicd.imageRetention in opscrew/plan.yaml after `opscrew design`.";

export interface InterviewResult {
  requirements: Requirements;
  /** The questions that applied to this project (asked or answered from the file). */
  questions: Question[];
  /**
   * True when the chosen app (`appDir`) differed from the app `opscrew/architecture.json`
   * described, so the deterministic analysis was re-run for it (without the AI review).
   */
  reanalyzed: boolean;
  /**
   * For a server the user already has: how OpsCrew reaches it, saved in `.opscrew/server.json`
   * (never in `opscrew/requirements.yaml`).
   */
  ownServer?: OwnServerAnswers;
  /**
   * For a new server OpsCrew creates on the user's own hardware (a provider whose servers are set
   * up by host plans): its address, gateway, login key and access, saved in `.opscrew/server.json`
   * (never in `opscrew/requirements.yaml`).
   */
  created?: CreatedServer;
  /**
   * For the server of another of the user's OpsCrew apps, one OpsCrew created (`server.shares`):
   * that app's repository folder, app key and environment, or the server's facts that app's
   * project exported, saved in `.opscrew/server.json`. The facts hold the server's address: never
   * print them.
   */
  shares?: OwnShares;
  /**
   * For an existing Portainer: its address, pinned certificate, environment and the redeploy and
   * web modes, saved in `.opscrew/server.json` (never in `opscrew/requirements.yaml`; never the
   * token).
   */
  portainer?: PortainerAnswers;
  /**
   * For a hosting account: the hostname (the requirements' `domain`) and how OpsCrew reaches the
   * account, saved in `.opscrew/hosting.json` (never the token or the key).
   */
  hosting?: HostingAnswers;
  /**
   * For a Kubernetes cluster the user already runs: the kubeconfig context, the namespace and how
   * visitors reach the app, saved in `.opscrew/kubernetes.json` (never in
   * `opscrew/requirements.yaml`; never a credential).
   */
  kubernetes?: KubernetesAnswers;
}

const errorCode = (error: unknown) =>
  typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;

/**
 * Facts from the app's `architecture.json`, or fresh deterministic detection when it is unusable
 * (of the further app's own folder, `recorded`).
 */
async function loadFacts(deps: PhaseDeps, recorded: string | undefined): Promise<ProjectFacts> {
  const { paths } = deps;
  try {
    return (await readArtifact("architecture", paths.files.architecture)).facts;
  } catch (error) {
    const file = toPosixRelative(paths.root, paths.files.architecture);
    const analyze = `opscrew analyze${await appFlag(paths.root, paths.app)}`;
    if (errorCode(error) === "ARTIFACT_MISSING") {
      deps.reporter.info(
        `No ${file} yet, so OpsCrew detected the project again. Run \`${analyze}\` for the full analysis.`,
      );
    } else if (errorCode(error) === "ARTIFACT_INVALID") {
      deps.reporter.warn(
        `${file} is not valid, so OpsCrew detected the project again. Run \`${analyze}\` to rewrite it.`,
      );
    } else {
      throw error;
    }
    return detectProject(paths.root, await appDetectOptions(paths, recorded));
  }
}

/**
 * Deployable app folders when the facts describe the repository root of a monorepo with several
 * apps; empty otherwise (or when detection fails, which analyze reports), and always for a further
 * app, whose folder is its record's.
 */
async function appCandidatesFor(deps: PhaseDeps, facts: ProjectFacts): Promise<string[]> {
  if (deps.paths.app !== undefined || !describesRoot(facts)) return [];
  try {
    return (await detectProjectDetails(deps.paths.root)).appCandidates;
  } catch {
    return [];
  }
}

/** What `answers` turn on that OpsCrew does only for a repository on GitHub, in words. */
function gitHubOnlyAnswers({ signImages, deployTags }: InterviewAnswers): string[] {
  const on = (value: unknown) => !isBlank(value) && !/^(?:false|no?|off)$/i.test(String(value));
  return [
    ...(on(signImages) ? ["signing images"] : []),
    ...(on(deployTags) ? ["tagging deploys"] : []),
  ];
}

/**
 * The previous answers with what a readable `opscrew/plan.yaml` sets: the plan's bucket, always,
 * since design never moves it for an answer (`objectStorage` its provider, and
 * `keepExternalServices.s3` `false` unless answered); and signing and deploy tags when the plan
 * was written after those answers (the user may have changed them there since). The same order
 * rule as design's: answers newer than the plan replace its settings at the next design, so they
 * win here too. The interview's defaults and unanswered values start from this.
 */
export async function withPlanSettings(
  paths: ProjectPaths,
  answers: Requirements,
): Promise<Requirements> {
  const plan = await readArtifact("plan", paths.files.plan).catch(() => undefined);
  if (plan === undefined) return answers;
  const bucket = plan.storage?.objectStorage;
  const previous: Requirements =
    bucket === undefined
      ? answers
      : {
          ...answers,
          keepExternalServices: { s3: false, ...answers.keepExternalServices },
          objectStorage: bucket.provider,
        };
  if (Date.parse(previous.answeredAt) > Date.parse(plan.updatedAt)) return previous;
  const { enabled, release } = plan.cicd.deployTags;
  return {
    ...previous,
    signImages: plan.supplyChain.sign,
    deployTags: !enabled ? "off" : release ? "tag-and-release" : "tag",
  };
}

/**
 * Previous answers from `opscrew/requirements.yaml`, if the file exists and is valid, with the
 * plan's signing and deploy tags ({@link withPlanSettings}).
 */
async function loadPrevious(deps: PhaseDeps): Promise<Requirements | undefined> {
  try {
    const previous = await readArtifact("requirements", deps.paths.files.requirements);
    return await withPlanSettings(deps.paths, previous);
  } catch (error) {
    if (errorCode(error) === "ARTIFACT_MISSING") return undefined;
    if (errorCode(error) === "ARTIFACT_INVALID") {
      deps.reporter.warn(
        "The existing opscrew/requirements.yaml is not valid; its answers are not reused.",
      );
      return undefined;
    }
    throw error;
  }
}

/**
 * What `read` finds in `.opscrew/server.json` so far. A damaged file gives no previous answers and
 * `damaged: true`; it is set aside (never deleted) only once the new answers are valid.
 */
async function loadPreviousRecord<T>(
  read: () => Promise<T | undefined>,
): Promise<{ previous?: T; damaged?: true }> {
  try {
    const previous = await read();
    return previous === undefined ? {} : { previous };
  } catch (error) {
    if (errorCode(error) === "ARTIFACT_INVALID") return { damaged: true };
    throw error;
  }
}

/**
 * The interview's summary for a new server OpsCrew creates on the user's own hardware, or one the
 * user ordered that OpsCrew adopts.
 */
function createdWhere(provider: string): string {
  const { serverNoun, displayName } = cloudProvider(provider);
  return adoptsServers(provider)
    ? `, the ${serverNoun} you ordered at ${displayName}`
    : `, a new ${serverNoun} on ${displayName}`;
}

/**
 * The follow-ups for an existing Portainer: the address (asked first when interactive), the
 * certificate confirmed and the environments listed through `options.portainer`, then the rest.
 * Nothing is written here.
 */
export async function portainerAnswers(
  deps: PhaseDeps,
  options: Pick<InterviewOptions, "askPortainer" | "portainer">,
  given: PortainerAnswersGiven,
  context: PortainerContext,
): Promise<PortainerAnswers> {
  let split = given;
  const ask = hasFollowUps(split) ? undefined : options.askPortainer;
  const merge = (answers: InterviewAnswers) => {
    const more = splitFollowUps(answers, "portainer", PORTAINER_FIELDS);
    split = {
      values: { ...split.values, ...more.values },
      unknown: [...split.unknown, ...more.unknown],
      rest: split.rest,
    };
  };
  if (ask !== undefined) {
    merge(await ask(buildPortainerQuestions(context).filter((q) => q.id === "portainer.url")));
  }
  const url = portainerUrlAnswer(split, context);
  // Before anything reaches Portainer, so no output, error or audit entry shows its address.
  hidePortainerAddress(deps.redactor, url);
  const token = deps.env[PORTAINER_TOKEN_VAR]?.trim();
  if (token !== undefined && token !== "") deps.redactor.addLiteral(token, PORTAINER_TOKEN_VAR);
  const reached = await reachPortainer(url, token, context, options.portainer);
  const listed = { ...context, url, environments: reached.environments };
  if (ask !== undefined) {
    merge(await ask(buildPortainerQuestions(listed).filter((q) => q.id !== "portainer.url")));
  }
  return answersToPortainer(split, {
    ...listed,
    url,
    ...(reached.certFingerprint !== undefined ? { certFingerprint: reached.certFingerprint } : {}),
  });
}

/**
 * While prod is the app's only environment: both setups of FR-1537 with their commands
 * (`setupNote`), when the repository on GitHub has branches named like dev or staging. The
 * environments are added once prod is designed, so the choice is made in `opscrew env add`. Says
 * so and proposes nothing when git cannot read the remote's branches.
 */
async function environmentSetupNote(
  deps: PhaseDeps,
  facts: ProjectFacts,
): Promise<string | undefined> {
  // Another environment's files are under opscrew/environments/ (no plan is read here).
  if (await exists(join(deps.paths.artefactsDir, "environments"))) return undefined;
  try {
    const matches = await remoteEnvironmentBranches(gitClient(deps));
    // The branch design gives prod.
    return setupNote(matches, defaultBranchOf(facts));
  } catch (error) {
    deps.reporter.warn(
      `OpsCrew could not read your repository's branches on GitHub, so it proposes no setup of environments: ${errorMessage(error)}`,
    );
    return undefined;
  }
}

/**
 * The interview phase: builds the questions that cannot be inferred (previous answers pre-filled),
 * takes answers from `options.answers` or `options.ask`, validates them into requirements, writes
 * `opscrew/requirements.yaml` and records the phase. In a repository with several apps it asks
 * which one to deploy (`appDir`) and re-runs the deterministic analysis for the chosen app. For a
 * server the user already has (`provider: own`) it takes the follow-ups (`server.*`) from the
 * answers or `options.askServer` and saves them in `.opscrew/server.json`, never in
 * `opscrew/requirements.yaml`; for the server of another of the user's OpsCrew apps
 * (`server.shares*`) that app is checked first (`firstApp`, which refuses before anything is
 * written) and its server's address is saved with the reference; on a server the user owns its
 * login, way of serving and pinned host key become this app's own (`ownFirstApp`), with no
 * reference kept. With the server's facts in place of that app's folder (feature 095) nothing of
 * any folder is read: the facts are the reference, the app is recorded as joined, and their host
 * key is pinned in this app's `known_hosts`. For a new server OpsCrew creates on the user's own
 * hardware (a provider whose servers are set up by host plans) it takes its follow-ups (`server.address`, `server.gateway`,
 * the key and the access) from the answers or `options.askServer` and saves them in
 * `.opscrew/server.json` → `created`. With `server.shares*` no budget is needed (FR-3026): a terminal asks the budget
 * after the server's questions, and only for another server. For an existing Portainer
 * (`provider: portainer`) it takes the follow-ups (`portainer.*`) from the answers or
 * `options.askPortainer`, confirms Portainer's certificate and lists its environments through
 * `options.portainer`, and saves them in
 * `.opscrew/server.json` (never the token). For a hosting account (`provider: hosting`, offered
 * when the `OPSCREW_HOSTING_*` or `OPSCREW_SFTP_*` variables are set) it finds the panel, takes the
 * follow-ups (`hosting.*`) from the answers or `options.askHosting` (the hostname becomes the
 * `domain`; an SFTP host's key is confirmed) and saves the account in `.opscrew/hosting.json`
 * (never the token or the key). For a Kubernetes cluster the user already runs (`provider:
 * kubernetes`) it takes the follow-ups (`kubernetes.*`) from the answers or
 * `options.askKubernetes`, checks the context against the user's kubeconfig without contacting the
 * cluster, and saves them in `.opscrew/kubernetes.json`. The questions about the app's components (each hosted service,
 * each worker's command when no convention gives it) come from the answers or
 * `options.askComponents`. Missing or invalid answers throw `OpsCrewError("INVALID_INPUT")`
 * listing them; nothing is written then.
 */
export async function runInterview(
  deps: PhaseDeps,
  options: InterviewOptions = {},
): Promise<InterviewResult> {
  const { reporter, paths } = deps;
  return runPhase(deps, "interview", async () => {
    await ensureStateDir(paths);
    reporter.step("Collecting your deployment requirements");
    const recorded = await recordedAppDir(paths);
    const rawFacts = await loadFacts(deps, recorded);
    const declared = await readDeclared(paths.files);
    requireMailServerAvailable(declared);
    /** The app is a mail server, whose own name is its domain (feature 103). */
    const mail = declared?.mailServer;
    const facts = withDeclaredFacts(rawFacts, declared);
    const previousPlan = await readOptionalArtifact("plan", paths.files.plan).catch(
      () => undefined,
    );
    const noWeb = noWebCheckOf({ declared, previous: previousPlan, facts: rawFacts }) !== undefined;
    const explicitWeb =
      !noWeb && (declared?.app?.port !== undefined || declared?.app?.healthPath !== undefined);
    const previous = await loadPrevious(deps);
    const appCandidates = mail === undefined ? await appCandidatesFor(deps, facts) : [];
    const inferredProvider = providerFromTokens(deps.env);
    // Offered where they fit the app, as design will check them.
    const serverless = noWeb
      ? []
      : await serverlessTargetsFor(paths.root, facts, previous?.keepExternalServices ?? {}, noWeb);
    const platform = await platformBesideGitHub(deps, previousPlan);
    const context: InterviewContext = {
      ...(platform !== undefined ? { platform } : {}),
      ...(inferredProvider !== undefined ? { inferredProvider } : {}),
      ...(!noWeb && hostingReach(deps.env) !== undefined ? { hosting: true } : {}),
      ...(options.repositoryPrivate !== undefined
        ? { repositoryPrivate: options.repositoryPrivate }
        : {}),
      ...(serverless.length > 0 ? { serverless } : {}),
      ...(noWeb ? { noWeb: true } : explicitWeb ? { noWeb: false } : {}),
      ...(mail === undefined ? {} : { mailServer: true }),
    };
    const questions = buildQuestions(facts, previous, appCandidates, context);
    if (previous !== undefined) reporter.info("Your previous answers are pre-filled.");

    const previousForParse: Requirements | undefined =
      previous !== undefined && noWeb
        ? (() => {
            const { domain: _domain, ...rest } = previous;
            return {
              ...rest,
              dnsProvider:
                mail === undefined || previous.dnsProvider === "none"
                  ? ("none" as const)
                  : previous.dnsProvider,
              ...(onOneServer(previous.provider)
                ? {}
                : { provider: inferredProvider ?? DEFAULT_CLOUD_PROVIDER }),
            };
          })()
        : previous;

    const isInteractive = options.answers === undefined && options.ask !== undefined;
    const advancedMode = options.advanced === true;
    let answers: InterviewAnswers = {};
    // In a terminal the budget is asked once the server is known: an app on a server another of
    // the user's apps runs on (or on an already-owned/unpriced target) needs none (FR-3026).
    const budgetQuestion = questions.filter((q) => q.id === "budgetMonthly");
    let skipped: ReadonlySet<QuestionId> = new Set();
    let advancedDefaults: InterviewAnswers = {};

    if (options.answers !== undefined) {
      answers = options.answers;
    } else if (options.ask !== undefined) {
      const stage1 = questions.filter((q) => STAGE1_IDS.has(q.id));
      answers = { ...(await options.ask(stage1)) };
      const chosenProvider = resolveChosenProvider(answers, previousForParse, context);
      skipped = skippedQuestionIdsForProvider(chosenProvider);

      const coreRemaining = questions.filter(
        (q) => !STAGE1_IDS.has(q.id) && q.id !== "budgetMonthly" && !skipped.has(q.id),
      );
      if (advancedMode) {
        const dnsIndex = coreRemaining.findIndex((q) => q.id === "dnsProvider");
        const beforeDns = dnsIndex === -1 ? coreRemaining : coreRemaining.slice(0, dnsIndex);
        const afterDns = dnsIndex === -1 ? [] : coreRemaining.slice(dnsIndex + 1);
        const dnsQuestion = dnsIndex === -1 ? undefined : coreRemaining[dnsIndex];
        if (beforeDns.length > 0) {
          answers = { ...answers, ...(await options.ask(beforeDns)) };
        }
        // For hosting, the hostname comes from `hosting.hostname` later, so DNS is still asked.
        const askDns =
          mail !== undefined || !isBlank(answers.domain) || chosenProvider === "hosting";
        if (!askDns && dnsQuestion !== undefined && !Object.hasOwn(answers, "dnsProvider")) {
          answers = { ...answers, dnsProvider: "none" };
        }
        const tail = [...(askDns && dnsQuestion !== undefined ? [dnsQuestion] : []), ...afterDns];
        if (tail.length > 0) {
          answers = { ...answers, ...(await options.ask(tail)) };
        }
      } else {
        const essentialBeforeDns = coreRemaining.filter(
          (q) => !ADVANCED_QUESTION_IDS.has(q.id) && q.id !== "dnsProvider",
        );
        const dnsQuestion = coreRemaining.find((q) => q.id === "dnsProvider");
        if (essentialBeforeDns.length > 0) {
          answers = { ...answers, ...(await options.ask(essentialBeforeDns)) };
        }
        const askDns =
          mail !== undefined || !isBlank(answers.domain) || chosenProvider === "hosting";
        if (askDns && dnsQuestion !== undefined) {
          answers = { ...answers, ...(await options.ask([dnsQuestion])) };
        } else if (!askDns && dnsQuestion !== undefined && !Object.hasOwn(answers, "dnsProvider")) {
          answers = { ...answers, dnsProvider: "none" };
        }
        advancedDefaults = defaultAdvancedAnswers(questions);
      }
    }
    // The terminal's budget question, when its answers left the budget out.
    const askBudget =
      options.answers === undefined && isBlank(answers.budgetMonthly) ? options.ask : undefined;
    let split = splitFollowUps(answers, "server", SERVER_FIELDS);
    const portainerSplit = splitFollowUps(split.rest, "portainer", PORTAINER_FIELDS);
    const hostingSplit = splitFollowUps(portainerSplit.rest, "hosting", HOSTING_FIELDS);
    const kubernetesSplit = splitFollowUps(hostingSplit.rest, "kubernetes", KUBERNETES_FIELDS);
    let componentSplit = splitComponentAnswers(kubernetesSplit.rest, facts);
    const answered =
      mail === undefined ? componentSplit.rest : { ...componentSplit.rest, domain: mail.hostname };
    if (mail !== undefined && !isBlank(answers.domain) && answers.domain !== mail.hostname) {
      reporter.warn(
        `The answer for domain was ignored: the mail server's name is ${mail.hostname}, from mailServer.hostname in ${toPosixRelative(paths.root, paths.files.declared)}.`,
      );
    }
    const parse = (more: InterviewAnswers, noBudget: boolean): Requirements => {
      const parsed = answersToRequirements(
        { ...advancedDefaults, ...answered, ...more },
        {
          now: deps.clock.now(),
          facts,
          appCandidates,
          ...context,
          ...(previousForParse !== undefined ? { previous: previousForParse } : {}),
          noBudget,
        },
      );
      // A further app is the one in its record's folder (`opscrew app add`).
      const full = recorded === undefined ? parsed : { ...parsed, appDir: recorded };
      if (platform === undefined) return full;
      // OpsCrew signs images and tags deploys only on GitHub: neither answer is kept here.
      const { signImages: _signImages, deployTags: _deployTags, ...rest } = full;
      return rest;
    };
    // The budget waits for the server's answers, which may name another app's server (whose
    // reference an earlier interview may have kept): it is checked once they are known.
    let requirements: Requirements;
    try {
      requirements = parse({}, true);
    } catch (error) {
      // The answers are refused anyway: the refusal names everything missing, the budget too,
      // unless a terminal asks it later.
      if (askBudget === undefined) parse({}, false);
      throw error;
    }
    const ignored = platform === undefined ? [] : gitHubOnlyAnswers(answered);
    if (ignored.length > 0) {
      reporter.warn(
        `Left out of your answers: ${listText(ignored)}. OpsCrew does that only for a repository on GitHub so far, and this one is on ${platform}.`,
      );
    }
    skipped = skippedQuestionIdsForProvider(requirements.provider);
    // Asked once the provider and region are known: a hosted service's question names the price
    // of the server running it would need.
    if (!hasComponentAnswers(componentSplit) && options.askComponents !== undefined) {
      const componentQuestions = buildComponentQuestions(
        facts,
        requirements,
        await hostedAdditions(deps, facts, requirements),
        await keepsOwnStorage(deps, facts, requirements.provider),
      );
      if (componentQuestions.length > 0) {
        componentSplit = splitComponentAnswers(
          await options.askComponents(componentQuestions),
          facts,
        );
      }
    }
    requirements = applyComponentAnswers(requirements, componentSplit);
    let ownServer: OwnServerAnswers | undefined;
    let shares: OwnShares | undefined;
    let first: FirstAppView | undefined;
    let ownFirst: OwnFirstApp | undefined;
    let previousServer: OwnServerConnection | undefined;
    let ownServerContext: OwnServerContext | undefined;
    let essentialOwnAnswers: InterviewAnswers | undefined;
    let keptPreviousShares = false;
    let deferredOwnValidation = false;
    let created: CreatedServer | undefined;
    let adopted: AdoptedServer | undefined;
    /** The server the last interview described for OpsCrew to adopt at this provider. */
    let adoptedBefore: AdoptedServer | undefined;
    /** Whether the last interview already described the server OpsCrew creates at this provider. */
    let createdBefore = false;
    let damagedRecord = false;
    const resolveOwnServer = async (
      currentSplit: typeof split,
      serverContext: OwnServerContext,
    ) => {
      ownServer = undefined;
      shares = undefined;
      first = undefined;
      ownFirst = undefined;
      shares = await answersToSharedServer(currentSplit, serverContext);
      if (mail !== undefined && shares !== undefined) {
        requireMailServerAlone({
          shares:
            "facts" in shares ? shares.facts.plan.app.name : (shares.app ?? basename(shares.root)),
          apps: [],
          name: undefined,
          swarm: false,
        });
      }
      // On a server of the user's own this app is one more app there, with that server's login
      // (FR-3025), and no reference is kept. The server's facts are of a server OpsCrew created.
      ownFirst =
        shares === undefined || "facts" in shares ? undefined : await ownFirstApp(deps, shares);
      if (ownFirst !== undefined) {
        ownServer = ownFirst.answers;
        shares = undefined;
      } else if (shares !== undefined) {
        // The app named must allow a second app beside it (FR-3002): refused before anything is
        // written, and how to reach its server is read from its folder, or from the facts.
        first = await firstAppView(deps, shares);
      } else {
        ownServer = answersToOwnServer(currentSplit, serverContext);
        const note = portNote(currentSplit, ownServer, serverContext);
        if (note !== undefined) reporter.info(note);
      }
    };
    if (requirements.provider === "own") {
      const { damaged, ...loaded } = await loadPreviousRecord(() => readOwnServer(paths));
      previousServer = loaded.previous;
      damagedRecord = damaged === true;
      if (damagedRecord) {
        reporter.warn(
          "OpsCrew's record of your server (.opscrew/server.json) is damaged, so your earlier answers are not pre-filled.",
        );
      }
      const serverContext: OwnServerContext = {
        ...loaded,
        ...(options.suggestedReachable !== undefined
          ? { suggestedReachable: options.suggestedReachable }
          : {}),
        // Without a domain on Cloudflare the site can only be served with DNS only.
        cloudflareDomain:
          !noWeb && requirements.dnsProvider === "cloudflare" && requirements.domain !== undefined,
        // Served through the tunnel or the proxy it must fit Cloudflare's free certificate.
        ...(!noWeb && requirements.domain !== undefined ? { domain: requirements.domain } : {}),
        ...(noWeb ? { noWeb: true } : {}),
        root: paths.root,
        env: deps.env,
      };
      ownServerContext = serverContext;
      if (!hasFollowUps(split) && options.askServer !== undefined) {
        if (advancedMode) {
          split = splitFollowUps(
            await askServerQuestions(options.askServer, serverContext),
            "server",
            SERVER_FIELDS,
          );
        } else if (previousServer?.shares !== undefined && "root" in previousServer.shares) {
          // Keep the existing shared server in default mode unless the user customizes advanced options.
          // A reference by the server's facts (095) is asked again: its answer (a variable or a file) isn't recorded.
          keptPreviousShares = true;
          split = sharesSplitFromPrevious(previousServer.shares);
        } else {
          essentialOwnAnswers = await askEssentialServerQuestions(options.askServer, serverContext);
          split = splitFollowUps(essentialOwnAnswers, "server", SERVER_FIELDS);
          // Validate host, user and key eagerly before asking "Customize advanced options?",
          // leaving deep-domain checks until after the user can choose dns-only or shares.
          answersToOwnServer(split, { ...serverContext, domain: undefined });
        }
      }
      // In default mode with confirmAdvanced, wait to validate own-server answers until we know
      // whether the user wants to customize advanced server options (e.g. switch to dns-only or shares).
      if (
        isInteractive &&
        !advancedMode &&
        options.confirmAdvanced !== undefined &&
        (essentialOwnAnswers !== undefined || keptPreviousShares)
      ) {
        deferredOwnValidation = true;
      } else {
        await resolveOwnServer(split, serverContext);
      }
    } else if (adoptsServers(requirements.provider)) {
      // A server the user ordered in its provider's portal, which OpsCrew adopts once the plan is
      // approved and sets up by host plans (ADR 0029, D14 and D15).
      const { damaged, ...loaded } = await loadPreviousRecord(() => readAdoptedServer(paths));
      if (previous?.provider === requirements.provider) adoptedBefore = loaded.previous;
      damagedRecord = damaged === true;
      if (damagedRecord) {
        reporter.warn(
          "OpsCrew's record of your server (.opscrew/server.json) is damaged, so your earlier answers are not pre-filled.",
        );
      }
      const adoptedContext: AdoptedServerContext = {
        provider: requirements.provider,
        ...loaded,
        cloudflareDomain:
          !noWeb && requirements.dnsProvider === "cloudflare" && requirements.domain !== undefined,
        ...(!noWeb && requirements.domain !== undefined ? { domain: requirements.domain } : {}),
        ...(noWeb ? { noWeb: true } : {}),
      };
      let adoptedSplit = splitFollowUps(answers, "server", ADOPTED_SERVER_FIELDS);
      if (!hasFollowUps(adoptedSplit) && options.askServer !== undefined) {
        adoptedSplit = splitFollowUps(
          await options.askServer(buildAdoptedServerQuestions(adoptedContext)),
          "server",
          ADOPTED_SERVER_FIELDS,
        );
      }
      adopted = answersToAdoptedServer(adoptedSplit, adoptedContext);
    } else if (setsUpByHostPlan(requirements.provider)) {
      const { damaged, ...loaded } = await loadPreviousRecord(() => readCreatedServer(paths));
      // Only answered for this provider last time: after your own server, its login isn't the VM's.
      createdBefore = loaded.previous !== undefined && previous?.provider === requirements.provider;
      damagedRecord = damaged === true;
      if (damagedRecord) {
        reporter.warn(
          "OpsCrew's record of your server (.opscrew/server.json) is damaged, so your earlier answers are not pre-filled.",
        );
      }
      if (ordersInLocation(requirements.provider)) {
        // A new server OpsCrew orders in a declared provider location and sets up by host plans
        // (OVHcloud VPS): no LAN address or gateway is asked.
        const orderedContext = {
          provider: requirements.provider,
          ...loaded,
          cloudflareDomain:
            !noWeb &&
            requirements.dnsProvider === "cloudflare" &&
            requirements.domain !== undefined,
          ...(!noWeb && requirements.domain !== undefined ? { domain: requirements.domain } : {}),
          ...(noWeb ? { noWeb: true } : {}),
        };
        let orderedSplit = splitFollowUps(answers, "server", ORDERED_CREATED_SERVER_FIELDS);
        if (!hasFollowUps(orderedSplit) && options.askServer !== undefined) {
          orderedSplit = splitFollowUps(
            await options.askServer(buildOrderedCreatedServerQuestions(orderedContext)),
            "server",
            ORDERED_CREATED_SERVER_FIELDS,
          );
        }
        created = answersToOrderedCreatedServer(orderedSplit, orderedContext);
      } else {
        // A new server OpsCrew creates on the user's own hardware (ADR 0029, D15).
        const createdContext: CreatedServerContext = {
          provider: requirements.provider,
          ...loaded,
          ...(options.suggestedReachable !== undefined
            ? { suggestedReachable: options.suggestedReachable }
            : {}),
          cloudflareDomain:
            !noWeb &&
            requirements.dnsProvider === "cloudflare" &&
            requirements.domain !== undefined,
          ...(!noWeb && requirements.domain !== undefined ? { domain: requirements.domain } : {}),
          ...(noWeb ? { noWeb: true } : {}),
        };
        let createdSplit = splitFollowUps(answers, "server", CREATED_SERVER_FIELDS);
        if (!hasFollowUps(createdSplit) && options.askServer !== undefined) {
          createdSplit = splitFollowUps(
            await askCreatedServerQuestions(options.askServer, createdContext),
            "server",
            CREATED_SERVER_FIELDS,
          );
        }
        created = answersToCreatedServer(createdSplit, createdContext);
      }
    } else if (hasFollowUps(split)) {
      reporter.warn(
        "The answers about a server you already have (server.*) were ignored, because the app does not run on your own server.",
      );
    }
    let portainer: PortainerAnswers | undefined;
    if (requirements.provider === "portainer") {
      // A damaged record stops here: it lists what OpsCrew created in Portainer, never set aside.
      const previousPortainer = await readPortainerConnection(paths);
      portainer = await portainerAnswers(deps, options, portainerSplit, {
        ...(previousPortainer !== undefined ? { previous: previousPortainer } : {}),
        cloudflareDomain:
          requirements.dnsProvider === "cloudflare" && requirements.domain !== undefined,
        ...(requirements.domain !== undefined ? { domain: requirements.domain } : {}),
      });
    } else if (hasFollowUps(portainerSplit)) {
      reporter.warn(
        "The answers about an existing Portainer (portainer.*) were ignored, because the app does not run in your Portainer.",
      );
    }
    let kubernetes: KubernetesAnswers | undefined;
    if (requirements.provider === "kubernetes") {
      if (mail !== undefined) {
        throw new OpsCrewError("INVALID_INPUT", `A mail server can't run there: ${MAIL_SERVER_ALONE}.`, {
          hint: "Choose a cloud server or a server you already have in `opscrew interview`.",
        });
      }
      kubernetes = await kubernetesAnswers(deps, kubernetesSplit, {
        ...(noWeb ? { noWeb: true } : {}),
        ...(options.askKubernetes !== undefined ? { askKubernetes: options.askKubernetes } : {}),
        ...(options.kubeconfig !== undefined ? { config: options.kubeconfig } : {}),
        cloudflareDomain:
          requirements.dnsProvider === "cloudflare" && requirements.domain !== undefined,
        ...(requirements.domain !== undefined ? { domain: requirements.domain } : {}),
      });
    } else if (hasFollowUps(kubernetesSplit)) {
      reporter.warn(
        "The answers about a Kubernetes cluster (kubernetes.*) were ignored, because the app does not run in your Kubernetes cluster.",
      );
    }
    let hosting: HostingAnswers | undefined;
    // When hosting's domain came from `hosting.hostname` after a blank initial `domain`,
    // preserve a `dnsProvider` answered explicitly (e.g. `cloudflare`) instead of forcing `other`.
    const explicitHostingDns = (() => {
      if (typeof answered.dnsProvider !== "string") return undefined;
      const value = answered.dnsProvider.trim().toLowerCase();
      return value === "cloudflare" || value === "other" ? value : undefined;
    })();
    const applyHostingDomain = (current: Requirements): Requirements =>
      hosting === undefined
        ? current
        : RequirementsSchema.parse({
            ...current,
            domain: hosting.hostname,
            dnsProvider:
              current.dnsProvider === "none"
                ? (explicitHostingDns ?? "other")
                : current.dnsProvider,
          });
    if (requirements.provider === "hosting") {
      hosting = await hostingAnswers(deps, hostingSplit, {
        ...(options.askHosting !== undefined ? { askHosting: options.askHosting } : {}),
        ...(requirements.domain !== undefined ? { domain: requirements.domain } : {}),
      });
      // The hostname is the app's domain; its DNS is where the interview said, else the user's.
      requirements = applyHostingDomain(requirements);
    } else if (hasFollowUps(hostingSplit)) {
      reporter.warn(
        "The answers about a hosting account (hosting.*) were ignored, because the app does not run on a hosting account.",
      );
    }
    const encryptQuestion =
      onOneServer(requirements.provider) && mail === undefined
        ? encryptDataQuestion(previous)
        : undefined;
    let extraAnswers: InterviewAnswers = {};
    if (
      advancedMode &&
      encryptQuestion !== undefined &&
      askBudget !== undefined &&
      !Object.hasOwn(answers, "encryptData")
    ) {
      extraAnswers = { ...extraAnswers, ...(await askBudget([encryptQuestion])) };
      requirements = applyHostingDomain(
        applyComponentAnswers(parse(extraAnswers, true), componentSplit),
      );
    }
    const needsBudget =
      targetNeedsBudget(requirements.provider) && first === undefined && ownFirst === undefined;
    if (needsBudget) {
      const budget = askBudget === undefined ? {} : await askBudget(budgetQuestion);
      extraAnswers = { ...extraAnswers, ...budget };
      requirements = applyHostingDomain(
        applyComponentAnswers(parse(extraAnswers, false), componentSplit),
      );
    } else {
      requirements = applyHostingDomain(
        applyComponentAnswers(parse(extraAnswers, true), componentSplit),
      );
    }
    if (isInteractive && !advancedMode && options.ask !== undefined) {
      const wantsAdvanced =
        options.confirmAdvanced === undefined
          ? false
          : await options.confirmAdvanced(
              customizeAdvancedQuestion({
                ownServer: requirements.provider === "own",
                storesData: asksDataCriticality(facts, context),
                mailServer: mail !== undefined,
                onOneServer: onOneServer(requirements.provider),
              }),
            );
      if (wantsAdvanced) {
        const coreAdvancedQuestions: Question[] = [
          ...questions.filter((q) => ADVANCED_QUESTION_IDS.has(q.id) && !skipped.has(q.id)),
          ...(encryptQuestion !== undefined ? [encryptQuestion] : []),
        ];
        if (coreAdvancedQuestions.length > 0) {
          extraAnswers = { ...extraAnswers, ...(await options.ask(coreAdvancedQuestions)) };
        }
        requirements = applyHostingDomain(
          applyComponentAnswers(parse(extraAnswers, !needsBudget), componentSplit),
        );
        if (
          requirements.provider === "own" &&
          ownServerContext !== undefined &&
          options.askServer !== undefined &&
          (essentialOwnAnswers !== undefined || keptPreviousShares)
        ) {
          const advancedServer =
            essentialOwnAnswers !== undefined
              ? await askAdvancedServerQuestions(
                  options.askServer,
                  ownServerContext,
                  essentialOwnAnswers,
                )
              : {
                  kind: "full" as const,
                  answers: await askServerQuestions(options.askServer, ownServerContext),
                };
          split = splitFollowUps(advancedServer.answers, "server", SERVER_FIELDS);
          await resolveOwnServer(split, ownServerContext);
          deferredOwnValidation = false;
        }
      } else {
        if (deferredOwnValidation && ownServerContext !== undefined) {
          await resolveOwnServer(split, ownServerContext);
          deferredOwnValidation = false;
        }
        reporter.info(
          previous === undefined
            ? "Using default advanced settings. Run `opscrew interview --advanced` to customize all options."
            : "Kept your previous advanced settings (or defaults). Run `opscrew interview --advanced` to customize all options.",
        );
      }
    }
    if (deferredOwnValidation && ownServerContext !== undefined) {
      await resolveOwnServer(split, ownServerContext);
    }
    const appliedQuestions = [
      ...questions.filter((q) => !skipped.has(q.id)),
      ...(encryptQuestion === undefined ? [] : [encryptQuestion]),
    ];
    // The analysis must describe the chosen app. Re-run it before saving the answers, so an app
    // folder detection rejects is never written to requirements.yaml.
    const reanalyzed =
      requirements.appDir !== undefined &&
      normalizeAppDir(requirements.appDir) !== normalizeAppDir(facts.appDir);
    if (reanalyzed && requirements.appDir !== undefined) {
      reporter.info(`Analysing ${requirements.appDir} again, the app you chose to deploy.`);
      await runAnalyze(deps, { ai: false, appDir: requirements.appDir });
      reporter.info(
        `${toPosixRelative(paths.root, paths.files.architecture)} now describes ${requirements.appDir}. The Analyst's AI review was not re-run; run \`opscrew analyze${await appFlag(paths.root, paths.app)}\` to add it.`,
      );
    }
    if (
      (ownServer !== undefined ||
        first !== undefined ||
        created !== undefined ||
        adopted !== undefined) &&
      damagedRecord
    ) {
      const copy = await setAsideServerAddresses(paths);
      if (copy !== undefined) {
        reporter.warn(
          `Kept the damaged record as ${toPosixRelative(paths.root, copy)} and started a new one. OpsCrew asks you to confirm your server's host key again when it next connects.`,
        );
      }
    }
    if (ownFirst !== undefined) {
      // That app's login and pinned host key, copied into this app's state on this computer.
      await recordOwnFirstApp(paths, ownFirst);
      reporter.info(
        `Saved how to reach the server of "${ownFirst.plan.app.name}" in .opscrew/server.json, on this computer only: this app runs there as one more app on your server, with the same login.`,
      );
    } else if (ownServer !== undefined) {
      // Connection details stay on this computer: never in requirements.yaml.
      await recordOwnServerAnswers(paths, ownServer);
      reporter.info(
        "Saved how to reach your server in .opscrew/server.json, on this computer only.",
      );
    }
    if (created !== undefined) {
      // The new server's address, gateway and login key stay on this computer.
      await recordCreatedServer(paths, created);
      // A first new server: an earlier server's login is forgotten, so design never inspects it
      // and provision records the new server's own once it answers. The same server again: the
      // login provision recorded (address, user, port, host key) takes the new answers; its
      // public addresses only while the server isn't at home, where they're detected on each run.
      const login = createdBefore ? await readOwnServer(paths) : undefined;
      if (login === undefined) await recordOwnServer(paths, undefined);
      else {
        const {
          agent: _agent,
          keyPath: _key,
          reachable: _reach,
          serve: _serve,
          home,
          publicIpv4,
          publicIpv6,
          ...kept
        } = login;
        await recordOwnServer(paths, {
          ...kept,
          ...(created.home === undefined && publicIpv4 !== undefined ? { publicIpv4 } : {}),
          ...(created.home === undefined && publicIpv6 !== undefined ? { publicIpv6 } : {}),
          ...createdAnswers(created, home),
        });
      }
      reporter.info(
        "Saved the new server's address and how OpsCrew logs in to it in .opscrew/server.json, on this computer only.",
      );
    }
    if (adopted !== undefined) {
      // The server's id and the key of its root login stay on this computer.
      await recordAdoptedServer(paths, adopted);
      // Another server than the one described before: the earlier login is forgotten, so design
      // never inspects it and provision records the adopted server's own once it answers. The same
      // server again: the login provision recorded (address, root, host key) takes the new answers.
      const login =
        adoptedBefore?.serverId === adopted.serverId ? await readOwnServer(paths) : undefined;
      if (login === undefined) await recordOwnServer(paths, undefined);
      else {
        const { agent: _agent, keyPath: _key, reachable: _reach, serve: _serve, ...kept } = login;
        await recordOwnServer(paths, { ...kept, ...adoptedAnswers(adopted) });
      }
      reporter.info(
        "Saved the id of the server you ordered and how OpsCrew logs in to it in .opscrew/server.json, on this computer only.",
      );
    }
    if (shares !== undefined && first !== undefined) {
      // The other app's folder and its server's address stay on this computer.
      await recordSharedServerAnswers(
        paths,
        shares,
        { ...first.login, hostKey: first.hostKey.fingerprint },
        previousServer,
      );
      const name = first.plan.app.name;
      reporter.info(
        "facts" in shares
          ? `Saved that this app runs on the server of "${name}", with that server's address and host key from its facts, in .opscrew/server.json, on this computer only. This app logs in there with its own deploy key once the project of "${name}" joins it: write its request with \`opscrew shares request\`.`
          : `Saved that this app runs on the server of "${name}" in .opscrew/server.json, on this computer only. That app's deploy key stays where that app keeps it on this computer: OpsCrew reads it there and never copies it.`,
      );
    }
    if (portainer !== undefined) {
      // The address and environment stay on this computer; the token is never saved.
      await recordPortainerAnswers(paths, portainer);
      reporter.info(
        `Saved how to reach your Portainer in .opscrew/server.json, on this computer only. The access token stays in ${PORTAINER_TOKEN_VAR} and is never saved.`,
      );
    }
    if (kubernetes !== undefined) {
      // The context and namespace stay on this computer; the credentials stay in the kubeconfig.
      await recordKubernetesAnswers(paths, kubernetes);
      reporter.info(
        `Saved ${kubernetes.context === undefined ? "the namespace" : "the kubeconfig context and the namespace"} for your Kubernetes cluster in .opscrew/kubernetes.json, on this computer only. OpsCrew never saves the cluster's credentials.`,
      );
    }
    if (hosting !== undefined) {
      // How OpsCrew reaches the account stays on this computer; the token and the key are never saved.
      await recordHostingAnswers(paths, hosting);
      reporter.info(
        `Saved how to reach your hosting account in .opscrew/hosting.json, on this computer only. ${hosting.record.sftp === undefined ? `The token stays in ${HOSTING_TOKEN_VAR}` : `The key stays in the file ${SFTP_KEY_VAR} names`} and is never saved.`,
      );
    }
    await writeArtifact("requirements", paths.files.requirements, requirements);
    reporter.success(`Wrote ${toPosixRelative(paths.root, paths.files.requirements)}.`);
    const publicLog = signingPublicLog(options.repositoryPrivate);
    if (requirements.signImages === true && publicLog !== undefined) reporter.warn(publicLog);
    // OpsCrew pushes no images for an app in the user's cluster yet, so it deletes none.
    if (mail === undefined && requirements.provider !== "kubernetes") {
      reporter.info(IMAGE_RETENTION_NOTE);
    }
    const setup = await environmentSetupNote(deps, facts);
    if (setup !== undefined) reporter.info(setup);
    const budget = requirements.budgetMonthly;
    const sharedWith = (first ?? ownFirst)?.plan.app.name;
    const where =
      sharedWith !== undefined
        ? `, the server of "${sharedWith}"`
        : requirements.provider === "own"
          ? ", your own server"
          : requirements.provider === "portainer"
            ? ", your Portainer"
            : requirements.provider === "kubernetes"
              ? ", your Kubernetes cluster"
              : requirements.provider === "hosting"
                ? ", your hosting account"
                : isServerlessProvider(requirements.provider)
                  ? `, ${serverlessName(requirements.provider)}`
                  : setsUpByHostPlan(requirements.provider)
                    ? createdWhere(requirements.provider)
                    : requirements.region === undefined
                      ? ""
                      : `, ${requirements.region}`;
    await deps.state.markPhase(
      "interview",
      "ok",
      `${requirements.expectedMonthlyUsers} users${budget.amount > 0 ? `, ${budget.amount} ${budget.currency}/month` : ""}${where}`,
    );
    return {
      requirements,
      questions: appliedQuestions,
      reanalyzed,
      ...(ownServer ? { ownServer } : {}),
      ...(created ? { created } : {}),
      ...(shares ? { shares } : {}),
      ...(portainer ? { portainer } : {}),
      ...(hosting ? { hosting } : {}),
      ...(kubernetes ? { kubernetes } : {}),
    };
  });
}
