import type { ManagedCloudProviderId, VpsProviderId } from "@opscrew/contracts";
import { listText } from "@opscrew/core";
import {
  type DeployProvider,
  isServerlessProvider,
  MAIL_SERVER_ALONE,
  onOneServer,
  type ProjectFacts,
  type Question,
  type QuestionId,
  QuestionSchema,
  type Requirements,
  runsWithoutWeb,
  type ServerlessProvider,
  type ServiceKind,
} from "@opscrew/plan-schema";
import { CLOUD_PROVIDERS, setsUpByHostPlan } from "@opscrew/providers";
import { frameworkName } from "../analyze/summary";
import { INTERNET_TERMS } from "../benchmark/terms";
import { hostedKinds } from "../design/components";
import { NO_WEB_TARGET_REASON } from "../design/plan";
import { DEFAULT_CLOUD_PROVIDER, providerProfile } from "../providers";
import { withDefault } from "./follow-ups";

/** Answers keyed by question id (requirements field). Values come from a prompt or a YAML file. */
export type InterviewAnswers = Record<string, unknown>;

/** Services whose data loss matters; without one of them the data-criticality question is skipped. */
const DATA_SERVICES: ReadonlySet<ServiceKind> = new Set([
  "postgres",
  "mysql",
  "mongodb",
  "sqlite",
  "supabase",
  "firebase",
]);

/** True when the app stores data in a database, so data criticality must be asked. */
export function storesData(facts: ProjectFacts): boolean {
  return facts.services.some((s) => DATA_SERVICES.has(s.kind));
}

/** Context the interview cannot read from the facts. */
export interface InterviewContext {
  /**
   * The provider inferred from the API tokens that are set (`providerFromTokens(env)`); used as
   * the provider default when there is no previous answer. Without it the default is `hetzner`.
   */
  inferredProvider?: VpsProviderId;
  /**
   * Whether the GitHub repository is private, when known; the signing question then says whether
   * its name becomes public (FR-1219).
   */
  repositoryPrivate?: boolean;
  /**
   * The name of the platform the repository is on when that isn't GitHub: the questions about
   * signing and deploy tags, which work only on GitHub, are then not asked.
   */
  platform?: string;
  /**
   * The server-less targets that fit the app (`serverlessTargetsFor`), which the provider question
   * offers; none without it.
   */
  serverless?: readonly ServerlessProvider[];
  /**
   * Whether the environment reaches a hosting account (`hostingReach`: the `OPSCREW_HOSTING_*` or
   * `OPSCREW_SFTP_*` variables), which the provider question then offers.
   */
  hosting?: boolean;
  /**
   * True when the app has no web process (`opscrew/declared.yaml` sets `app.healthCheck`, or
   * detection says `appKind: "worker"`): skips `domain` and `dnsProvider`, restricts targets to
   * FR-6803's supported servers, and notes why the other targets don't fit.
   */
  noWeb?: boolean;
  /**
   * True when the app is a mail server (`mailServer` in `opscrew/declared.yaml`, feature 103), with
   * `noWeb`: its domain is known, its data is always asked about, and nothing about visitors,
   * images or deploys is asked.
   */
  mailServer?: boolean;
}

/**
 * True when the app keeps data worth a question: it uses a database ({@link storesData}), or it is
 * a mail server.
 */
export function asksDataCriticality(
  facts: ProjectFacts,
  context: Pick<InterviewContext, "mailServer">,
): boolean {
  return context.mailServer === true || storesData(facts);
}

/** The provider question's answers for the clouds whose own services run the app (ADR 0040). */
const MANAGED_CLOUD_OPTIONS: readonly {
  value: ManagedCloudProviderId;
  label: string;
  hint: string;
}[] = [
  {
    value: "aws",
    label: "Amazon Web Services (AWS)",
    hint: "AWS's own services run the app and its database; needs an AWS account; usually costs more than a server",
  },
  {
    value: "azure",
    label: "Microsoft Azure",
    hint: "Azure's own services run the app and its database; needs an Azure subscription; usually costs more than a server",
  },
  {
    value: "gcp",
    label: "Google Cloud",
    hint: "Google Cloud's own services run the app and its database; needs a Google Cloud project; usually costs more than a server",
  },
];

/** The provider question's hints for the server-less targets. */
const SERVERLESS_HINTS: Readonly<Record<ServerlessProvider, string>> = {
  "cloudflare-workers":
    "Cloudflare serves the site from its edge, with no server to rent or patch; free for static files, and server-side rendering for Astro, Next.js, Nuxt and SvelteKit; uses your domain (DNS on Cloudflare) or Cloudflare's *.workers.dev address if you leave the domain empty",
  "github-pages":
    "GitHub publishes the static site from your repository's workflow at no cost; public repositories, or private ones on a paid GitHub plan; no custom headers and no commercial use; needs the domain's DNS on Cloudflare",
};

/** FR-1219: what signing makes public for a private repository. */
export function signingPublicLog(repositoryPrivate: boolean | undefined): string | undefined {
  if (repositoryPrivate === false) return undefined;
  const log = "its name and the deploy workflow's path appear in Sigstore's public log";
  return repositoryPrivate === true
    ? `Your repository is private, but once images are signed ${log}.`
    : `If your repository is private, ${log} once images are signed.`;
}

/**
 * The provider default: the previous answer, else the one inferred from tokens, else Hetzner. A
 * previous server-less target or hosting account is the default only while the question offers it
 * (`context.serverless`, `context.hosting`).
 */
export function defaultProvider(
  previous: Pick<Requirements, "provider"> | undefined,
  context: InterviewContext = {},
): DeployProvider {
  const before = previous?.provider;
  const offered =
    context.noWeb === true
      ? before !== undefined && (context.mailServer === true ? onOneServer : runsWithoutWeb)(before)
      : isServerlessProvider(before)
        ? (context.serverless ?? []).includes(before)
        : before !== "hosting" || context.hosting === true;
  return (offered ? before : undefined) ?? context.inferredProvider ?? DEFAULT_CLOUD_PROVIDER;
}

/**
 * Answers inferred from the facts for questions that are not asked (no database → data
 * criticality `none`; every hosted service the app uses is kept until the user says otherwise,
 * `hostedKinds`), the provider inferred from tokens (else `hetzner`) and defaults for optional
 * questions.
 */
export function inferredAnswers(
  facts: ProjectFacts,
  context: InterviewContext = {},
): Partial<Record<QuestionId, unknown>> {
  const inferred: Partial<Record<QuestionId, unknown>> = {};
  inferred.provider = defaultProvider(undefined, context);
  if (context.mailServer === true) {
    inferred.dataCriticality = "important";
    // A mail server is sized for mailcow, not for visitors.
    inferred.expectedMonthlyUsers = "<1k";
  } else if (!storesData(facts)) inferred.dataCriticality = "none";
  inferred.keepExternalServices = Object.fromEntries(
    hostedKinds(facts).map((kind) => [kind, true]),
  );
  return inferred;
}

/** True when the facts describe the repository root (no app folder was chosen). */
export function describesRoot(facts: ProjectFacts): boolean {
  return facts.appDir === ".";
}

/** Short description of a candidate app from the frameworks detected in its folder. */
function candidateHint(facts: ProjectFacts, dir: string): string | undefined {
  const names = [
    ...new Set(facts.frameworks.filter((f) => f.path === dir).map((f) => frameworkName(f.name))),
  ];
  return names.length > 0 ? listText(names) : undefined;
}

/**
 * The interview questions for a project: only those that cannot be inferred from the facts, with
 * previous answers pre-filled as defaults. When the facts describe the repository root and
 * `appCandidates` (from `detectProjectDetails`) lists several apps, the first question asks which
 * one to deploy (`appDir`). The provider question offers the cloud providers, each provider whose
 * servers are set up by host plans as a new server on it (whose follow-ups come from
 * `buildCreatedServerQuestions`), a server the user already has (`own`, whose follow-ups come
 * from `buildServerQuestions`), an existing
 * Portainer (`portainer`, whose follow-ups come from `buildPortainerQuestions`) and an existing
 * Kubernetes cluster (`kubernetes`, whose follow-ups come from `buildKubernetesQuestions`); for
 * all three the region is ignored. This computer (`localhost`) ignores the region, the domain and its DNS.
 * Cloudflare's hosting and GitHub Pages are offered where they fit (`context.serverless`), and a
 * hosting account when the environment reaches one (`context.hosting`, whose follow-ups come from
 * `hostingAnswers`); they ignore the region too. It defaults to the previous answer, then `context.inferredProvider`, then
 * `hetzner`. The last two offer image signing (saying what a private repository makes public,
 * from `context.repositoryPrivate`) and deploy tags, both off by default and only for a repository on
 * GitHub (`context.platform`). The questions about the
 * app's components (its hosted services, its workers' commands) come from
 * `buildComponentQuestions`. Every question is validated with `QuestionSchema`.
 */
export function buildQuestions(
  facts: ProjectFacts,
  previous?: Requirements,
  appCandidates: readonly string[] = [],
  context: InterviewContext = {},
): Question[] {
  const mail = context.mailServer === true;
  const noWeb = context.noWeb ?? facts.appKind === "worker";
  const providerContext: InterviewContext = noWeb ? { ...context, noWeb: true } : context;
  const questions: Question[] = [];
  if (describesRoot(facts) && appCandidates.length > 1) {
    const previousApp = previous?.appDir;
    questions.push({
      id: "appDir",
      prompt: "This repository contains several apps. Which one should OpsCrew deploy?",
      help: "OpsCrew deploys one app. It builds the app from the repository root, so code shared from other folders is included.",
      kind: "single-select",
      options: appCandidates.map((dir) => {
        const hint = candidateHint(facts, dir);
        return { value: dir, label: dir, ...(hint !== undefined ? { hint } : {}) };
      }),
      ...withDefault(
        previousApp !== undefined && appCandidates.includes(previousApp) ? previousApp : undefined,
      ),
      required: true,
    });
  }
  if (!mail) {
    questions.push({
      id: "expectedMonthlyUsers",
      prompt: "How many people will use the app each month?",
      help: "A rough guess is fine. It decides the server size.",
      kind: "single-select",
      options: [
        { value: "<1k", label: "Fewer than 1,000" },
        { value: "1k-10k", label: "1,000 to 10,000" },
        { value: "10k-100k", label: "10,000 to 100,000" },
        { value: ">100k", label: "More than 100,000" },
      ],
      ...withDefault(previous?.expectedMonthlyUsers),
      required: true,
    });
  }
  questions.push(
    {
      id: "budgetMonthly",
      prompt: "What is your monthly budget for hosting?",
      help: "In EUR or USD, for example 10 EUR. OpsCrew shows which options fit it.",
      kind: "money",
      // An app on another app's server needed none (0): no default then.
      ...withDefault(previous?.budgetMonthly.amount === 0 ? undefined : previous?.budgetMonthly),
      required: true,
    },
    {
      id: "provider",
      prompt: "Where should OpsCrew run your app?",
      ...(noWeb
        ? {
            help: `Other targets (a container manager you already run, this computer, hosting accounts, server-less and managed clouds) are not offered: ${mail ? MAIL_SERVER_ALONE : NO_WEB_TARGET_REASON}.`,
          }
        : {}),
      kind: "single-select",
      options: [
        // A provider whose servers are set up by host plans creates a new server of the user's own
        // (ADR 0029, D15); its follow-ups come from `buildCreatedServerQuestions`. One whose
        // servers are ordered in its portal adopts the one the user ordered (D14), with the
        // follow-ups of `buildAdoptedServerQuestions`.
        ...CLOUD_PROVIDERS.map(({ id, displayName, serverNoun, texts, terraform }) => ({
          value: id,
          label: terraform.connectorServerAdoption
            ? `A ${serverNoun} you order at ${displayName}`
            : setsUpByHostPlan(id)
              ? `A new ${serverNoun} on ${displayName}`
              : texts.interview.label,
          hint: texts.interview.hint,
        })),
        ...(noWeb ? [] : MANAGED_CLOUD_OPTIONS),
        ...(noWeb ? [] : (context.serverless ?? [])).map((id) => ({
          value: id,
          label: providerProfile(id).displayName,
          hint: SERVERLESS_HINTS[id],
        })),
        {
          value: "own",
          label: "A server you already have",
          hint: noWeb
            ? "a public Ubuntu or Debian server you reach over SSH with a key; you already pay for it"
            : "an Ubuntu or Debian server you reach over SSH with a key, rented anywhere, also a computer at home; you already pay for it",
        },
        ...(noWeb
          ? []
          : [
              {
                value: "portainer",
                label: "My existing Portainer",
                hint: "a Portainer you already run, for example on a NAS or a home server; OpsCrew deploys the app as a stack through Portainer's API and changes nothing else on the host",
              },
            ]),
        ...(mail
          ? []
          : [
              {
                value: "kubernetes",
                label: "A Kubernetes cluster you already run",
                hint: "OpsCrew deploys the app into one namespace you name (EKS, GKE, AKS, DigitalOcean, k3s or another cluster) and never creates or changes the cluster; its database stays outside the cluster",
              },
            ]),
        ...(noWeb
          ? []
          : [
              ...(context.hosting === true
                ? [
                    {
                      value: "hosting",
                      label: "A hosting account",
                      hint: "a shared hosting account you already pay for (cPanel, Plesk, DirectAdmin, or a host you reach over SFTP); OpsCrew sets the app up there and deploys each release to it, with no server to run",
                    },
                  ]
                : []),
              {
                value: "localhost",
                label: "This computer",
                hint: "the app's production stack in this computer's Docker, at a .localhost address only this computer reaches; no server, domain or price",
              },
            ]),
      ],
      default: defaultProvider(previous, providerContext),
      required: true,
    },
    {
      id: "region",
      prompt: "Where are most of your users?",
      help: "The server goes to the chosen provider's closest data centre.",
      kind: "single-select",
      options: [
        { value: "eu-central", label: "Central Europe" },
        { value: "eu-north", label: "Northern Europe" },
        { value: "us-east", label: "United States, east coast" },
        { value: "us-west", label: "United States, west coast" },
        { value: "ap-southeast", label: "Southeast Asia (Singapore)" },
      ],
      ...withDefault(previous?.region),
      required: true,
    },
    {
      id: "uptime",
      prompt: "How much downtime is acceptable?",
      kind: "single-select",
      options: [
        {
          value: "best-effort",
          label: "Some downtime is fine",
          hint: "side projects, demos",
        },
        { value: "standard", label: "Short outages are acceptable", hint: "most apps" },
        {
          value: "high",
          label: "It must stay up",
          hint: "paying customers; costs more",
        },
      ],
      default: previous?.uptime ?? "standard",
      required: true,
    },
  );

  if (asksDataCriticality(facts, context)) {
    questions.push({
      id: "dataCriticality",
      prompt: mail
        ? "How bad would it be to lose the mail?"
        : "How bad would it be to lose the app's data?",
      help: "Anything other than 'not a problem' turns on automated backups in prod; dev and staging rely on OpsCrew's own snapshots. In a Kubernetes cluster you already run OpsCrew turns on neither: a hosted database is backed up where it is, and one OpsCrew runs there has copies once you say where they go.",
      kind: "single-select",
      options: [
        { value: "none", label: "Not a problem", hint: "the data can be recreated" },
        { value: "important", label: "Painful", hint: "daily backups" },
        { value: "critical", label: "Unacceptable", hint: "backups and extra care" },
      ],
      default: previous?.dataCriticality ?? "important",
      required: true,
    });
  }

  if (!noWeb) {
    questions.push(
      {
        id: "domain",
        prompt: "Which domain should the app use? Leave empty to decide later.",
        help: "For example app.example.com. You can add one later.",
        kind: "text",
        ...withDefault(previous?.domain),
        required: false,
      },
      {
        id: "dnsProvider",
        prompt: "Where is the domain's DNS managed?",
        help: "Ignored when you leave the domain empty. With Cloudflare, OpsCrew can set up DNS for you.",
        kind: "single-select",
        options: [
          { value: "cloudflare", label: "Cloudflare" },
          { value: "other", label: "Another provider", hint: "you add the DNS record yourself" },
          { value: "none", label: "No domain yet" },
        ],
        ...withDefault(previous?.dnsProvider),
        required: false,
      },
    );
  }

  // The mail server's records go in its mail domain's zone; its own name is in declared.yaml.
  if (mail) {
    const before = previous?.dnsProvider;
    questions.push({
      id: "dnsProvider",
      prompt: "Where is the mail domain's DNS managed?",
      help: "The mail server's records go there. With Cloudflare, OpsCrew can set up DNS for you.",
      kind: "single-select",
      options: [
        { value: "cloudflare", label: "Cloudflare" },
        { value: "other", label: "Another provider", hint: "you add the DNS records yourself" },
      ],
      ...withDefault(before === "none" ? undefined : before),
      required: false,
    });
    return questions.map((q) => QuestionSchema.parse(q));
  }

  if (context.platform !== undefined) return questions.map((q) => QuestionSchema.parse(q));
  const publicLog = signingPublicLog(context.repositoryPrivate);
  questions.push(
    {
      id: "signImages",
      prompt: "Sign each image, so anyone can check it was built by your workflow?",
      help: `OpsCrew signs with Sigstore's keyless signing (cosign); no key to keep.${publicLog === undefined ? "" : ` ${publicLog}`}`,
      kind: "confirm",
      default: previous?.signImages ?? false,
      required: false,
    },
    {
      id: "deployTags",
      prompt: "Tag each successful deploy in the repository?",
      help: "A deploy-<date and time> git tag on the deployed commit, so you can see what ran when and find the version to go back to.",
      kind: "single-select",
      options: [
        { value: "off", label: "No tags" },
        { value: "tag", label: "A git tag" },
        {
          value: "tag-and-release",
          label: "A git tag and a GitHub Release",
          hint: "the release names the image digest",
        },
      ],
      default: previous?.deployTags ?? "off",
      required: false,
    },
  );

  return questions.map((q) => QuestionSchema.parse(q));
}

/**
 * The one encryption-at-rest question asked once for server targets (`onOneServer(provider)`),
 * default `false`, never for other targets (feature 081, T8113; Plan design 1).
 */
export function encryptDataQuestion(previous?: Pick<Requirements, "encryptData">): Question {
  return QuestionSchema.parse({
    id: "encryptData",
    prompt: "Encrypt the app's data at rest on the server?",
    help: "After a restart the site stays down until the data is unlocked.",
    kind: "confirm",
    default: previous?.encryptData ?? false,
    required: false,
  });
}

/**
 * Core interview questions hidden in default (simple) mode with sensible defaults pre-selected,
 * and asked when `--advanced` is passed or the user opts in via "Customize advanced options?".
 */
export const ADVANCED_QUESTION_IDS: ReadonlySet<QuestionId> = new Set([
  "uptime",
  "dataCriticality",
  "signImages",
  "deployTags",
  "encryptData",
]);

/**
 * Defaults for required advanced questions skipped in default mode, read directly from the built
 * questions so previous answers and question defaults stay the single source of truth. Optional
 * advanced fields (`signImages`, `deployTags`, `encryptData`) are intentionally left unset so
 * `answersToRequirements` preserves `previous` or omits them just like `--answers`.
 */
export function defaultAdvancedAnswers(questions: readonly Question[]): InterviewAnswers {
  const defaults: InterviewAnswers = {};
  for (const question of questions) {
    if (
      ADVANCED_QUESTION_IDS.has(question.id) &&
      question.required &&
      question.default !== undefined
    ) {
      defaults[question.id] = question.default;
    }
  }
  return defaults;
}

/** Internal prompt id for the default-mode opt-in confirmation (never persisted in requirements). */
export const CUSTOMIZE_ADVANCED_ID = "customizeAdvanced";

/** Single confirm prompt shown at the end of default interactive mode. */
export interface AdvancedConfirmQuestion extends Omit<Question, "id"> {
  id: typeof CUSTOMIZE_ADVANCED_ID;
  kind: "confirm";
  default: false;
  required: false;
}

/** Prompt ids of {@link BENCHMARK_QUESTIONS} (never persisted in requirements). */
export const BENCHMARK_ID = "benchmark";
export const BENCHMARK_INTERNET_ID = "benchmark.internet";

interface BenchmarkQuestion extends Omit<Question, "id"> {
  id: typeof BENCHMARK_ID | typeof BENCHMARK_INTERNET_ID;
  kind: "confirm";
  default: false;
}

/**
 * Asked in a terminal once the interview is through, for a server of the user's own (feature 106,
 * FR-10617): whether to measure it, and, only after a yes, whether to measure the internet speed
 * too, with all that publishes (FR-10619). Both are no by default.
 */
export const BENCHMARK_QUESTIONS: { measure: BenchmarkQuestion; internet: BenchmarkQuestion } = {
  measure: {
    id: BENCHMARK_ID,
    prompt: "Measure what your server can do now?",
    help: "OpsCrew looks at the server and shows the tests, how long they take and what gets slower meanwhile; nothing runs before you approve that. `opscrew benchmark` does the same at any time.",
    kind: "confirm",
    default: false,
    required: false,
  },
  internet: {
    id: BENCHMARK_INTERNET_ID,
    prompt: "Measure the server's internet speed too?",
    help: INTERNET_TERMS.consent,
    kind: "confirm",
    default: false,
    required: false,
  },
};

/** Builds the default-mode opt-in confirmation prompt tailored to the chosen target and app. */
export function customizeAdvancedQuestion(
  options: {
    ownServer?: boolean;
    storesData?: boolean;
    onOneServer?: boolean;
    mailServer?: boolean;
  } = {},
): AdvancedConfirmQuestion {
  const items = ["uptime"];
  if (options.storesData === true) items.push("backups/data criticality");
  if (options.mailServer !== true) items.push("image signing", "deploy tags");
  if (options.onOneServer === true && options.mailServer !== true) items.push("data encryption");
  const list = `${items[0]?.slice(0, 1).toUpperCase()}${items[0]?.slice(1)}, ${items.slice(1).join(", ")}`;
  const serverPart =
    options.ownServer === true
      ? ", and server connection details (SSH port, home server, Cloudflare tunnel/proxy, sharing another app's server)"
      : "";
  return {
    id: CUSTOMIZE_ADVANCED_ID,
    prompt: "Customize advanced options?",
    help: `${list}${serverPart}. Default settings are already pre-selected.`,
    kind: "confirm",
    default: false,
    required: false,
  };
}
